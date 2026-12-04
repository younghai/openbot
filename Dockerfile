# Built on the runner's own architecture: the output is JavaScript only, so the same build serves
# linux/amd64 and linux/arm64 without an emulator.
FROM --platform=$BUILDPLATFORM node:24-slim AS builder
WORKDIR /app

COPY pnpm-workspace.yaml pnpm-lock.yaml package.json ./
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
RUN corepack enable && pnpm install --frozen-lockfile

COPY apps/web/ apps/web/
RUN pnpm --filter @openbot/web build

COPY apps/server/ apps/server/
RUN pnpm --filter @openbot/server build && \
    pnpm deploy --filter @openbot/server --prod --legacy /prod/server

FROM node:24-slim
ARG INSTALL_PLAYWRIGHT=0
# The release workflow passes the git tag; a local build reports the version in the source
ARG OPENBOT_VERSION=0.1.0
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright

RUN apt-get update && \
    apt-get install -y --no-install-recommends curl python3 ca-certificates && \
    rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY --from=builder /prod/server/package.json ./package.json
COPY --from=builder /prod/server/dist/ ./dist/
COPY --from=builder /prod/server/node_modules/ ./node_modules/
COPY --from=builder /app/apps/web/dist/ ./web-dist/
# The full backup and restore scripts run inside the container: `docker compose run --rm backup`.
COPY scripts/ ./scripts/
# Every command and Python session a bot runs is wrapped in this (Landlock, no privilege needed).
COPY apps/server/sandbox/ ./sandbox/

RUN if [ "$INSTALL_PLAYWRIGHT" = "1" ]; then \
      ./node_modules/.bin/playwright install --with-deps chromium && \
      chmod -R a+rX /ms-playwright; \
    fi && \
    mkdir -p /data /home/node/.local /home/node/.cache /home/node/.npm && \
    chown -R node:node /data /home/node/.local /home/node/.cache /home/node/.npm
# /app stays root-owned on purpose: the server's code and the confinement wrapper are run by the
# server, and must not be replaceable by the user every command runs as.

USER node

ENV NODE_ENV=production
ENV OPENBOT_PORT=8940
ENV OPENBOT_HOST=0.0.0.0
ENV OPENBOT_DATA_DIR=/data
ENV OPENBOT_WEB_DIST=/app/web-dist
ENV OPENBOT_VERSION=$OPENBOT_VERSION
# In a container there is no one to ask: where nothing can confine a command, it does not run.
ENV OPENBOT_REQUIRE_SANDBOX=1

VOLUME /data
EXPOSE 8940
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD curl -fsS http://127.0.0.1:8940/api/health || exit 1

CMD ["node", "dist/index.js"]
