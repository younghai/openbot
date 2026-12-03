FROM node:24-slim AS builder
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

RUN if [ "$INSTALL_PLAYWRIGHT" = "1" ]; then \
      ./node_modules/.bin/playwright install --with-deps chromium && \
      chmod -R a+rX /ms-playwright; \
    fi && \
    mkdir -p /data && \
    chown -R node:node /app /data

USER node

ENV NODE_ENV=production
ENV OPENBOT_PORT=8940
ENV OPENBOT_HOST=0.0.0.0
ENV OPENBOT_DATA_DIR=/data
ENV OPENBOT_WEB_DIST=/app/web-dist

VOLUME /data
EXPOSE 8940
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD curl -fsS http://127.0.0.1:8940/api/health || exit 1

CMD ["node", "dist/index.js"]
