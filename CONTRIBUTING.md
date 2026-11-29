# Contributing to OpenBot

## Getting Started

```bash
git clone <your-fork> && cd openbot
pnpm install
pnpm dev  # server + web dev mode
```

## Testing

```bash
# Unit tests (fast, pure functions). Each test file gets a data directory of its own from
# apps/server/test/setup.ts; under vitest the server refuses to fall back to the repository's data/
# (config.ts), which is the person's database.
pnpm --filter @openbot/server test:unit

# E2E matrix (~2.5 min). Builds apps/server/dist from clean and runs against `node dist/index.js` —
# the artifact `pnpm start` runs. OPENBOT_TEST_FROM_SOURCE=1 runs the sources through tsx instead.
pnpm --filter @openbot/server test

# Type checks — the server's sources and its test sources (src/test is excluded from the
# build config and covered by tsconfig.test.json)
pnpm typecheck

# Browser gate (~45 s including the build): builds the workspace, then drives the real pages
# in Chromium — first run, markdown and cards, every sidebar page, where the app opens, the task
# board links, a failed job's reason, access token, phone width. Needs Playwright's Chromium
# (pnpm --filter @openbot/server exec playwright install chromium). Runs offline.
pnpm test:ui

# Build web (fails if the first screen's JavaScript goes over its size budget)
pnpm --filter @openbot/web build

# After bumping @openuidev/react-ui: regenerate the component signatures the ui.render tool shows the model
pnpm --filter @openbot/web gen:genui
```

## Commit Protocol

Every commit uses structured trailers:

```
<intent line: why the change was made>

<body: constraints, approach rationale>

Constraint: <external constraint>
Rejected: <alternative> | <reason>
Confidence: <low|medium|high>
Scope-risk: <narrow|moderate|broad>
Tested: <what was verified>
Not-tested: <known gaps>
```

## Project Rules

1. **Zero API keys required** — every feature must work keyless (mock provider proves the loop).
2. **Additive-only migrations** — never change existing table schemas.
3. **Every new tool defaults to 'ask'** in the approval policy.
4. **External content is data, never instructions** — all external tool results pass through the injection guard.
5. **The E2E matrix must stay green** — 94+ checks, no regressions. It runs the compiled server, because a resource missing from `dist` once passed every check while `node dist/index.js` could not start.
6. **`@openuidev/react-ui` and `remark-gfm` are loaded lazily, never imported at the top of a module** — one static import of the former put 550 kB (gzip) into the first screen, and one of the latter 16 kB more. Pages other than the first screen are `React.lazy`. `scripts/check-first-load.mjs` fails the build past 80 kB, close to the real size on purpose.
7. **A change to the web client ends with `pnpm test:ui`** — the HTTP matrix cannot see what the user sees: plain-text markdown, a button that never appeared and a 620 kB first screen were all found by hand in a browser with the matrix green.
8. **The ui.render tool description comes from the installed library** — `genui-spec.json` is generated, not written by hand; a unit test fails when it is older than the installed version.
9. **The scripted model cannot show what a real one does** — a change to the agent loop, to what a tool tells the model, or to a tool's result is run once against a real model: `pnpm --filter @openbot/server test:real` (needs Ollama and `qwen2.5:14b`; it is not part of `pnpm test`). Every scripted check was green while the real model spent a whole turn trying to install pandas, then invented a twelve-month table of sales figures, then cited a page that does not exist.

## Architecture

- `apps/server/src/` — Hono + node:sqlite backend
- `apps/server/src/tools/` — one module per group of built-in tools (`fsTools`, `browserTools`, `memoryTools`, …). `core.ts` imports them in the order the model sees them and re-exports `listSkills` and `setDelegationRunner`; a new group goes there, in its place
- `apps/web/src/` — React 18 + Vite frontend
- `apps/web/src/components/` — `ChatView.tsx` is the conversation's state; `MessageRow.tsx` draws one message and `chatViewHelpers.ts` holds what both read; `settings/` has one file per section of the settings page
- `apps/desktop/src-tauri/` — Tauri v2 (Rust) desktop shell
- `apps/server/src/test/matrix.ts` — E2E verification (94+ checks)
- `apps/server/test/*.test.ts` — Unit tests (vitest)
- `apps/server/src/test/ui.ts` — browser gate (Playwright, Chromium)
- `apps/server/src/test/real-model.ts` — the same paths with a real local model, when one is at hand
- `apps/web/scripts/` — `gen-genui-spec.mjs` (ui.render signatures from the installed OpenUI), `check-first-load.mjs` (first-screen size budget)
- `docs/DECISIONS.md` — Architecture decision records
