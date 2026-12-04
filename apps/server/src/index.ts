import fs from "node:fs";
import path from "node:path";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { ALLOW_UNAUTHENTICATED_PUBLIC, assertSafeBinding, ensureDirs, HOST, MEDIA_DIR, PORT, resolveWebDist, SKILLS_DIR, VERSION } from "./config.js";
import { requireAuth, wsTokenOk, AUTH_ENABLED } from "./auth.js";
import { api } from "./routes.js";
import { closeWsServer, handleUpgrade } from "./ws.js";
import { originAllowed } from "./origin.js";
import { wireDelegation } from "./agent/loop.js";
import { startRoutineScheduler, stopRoutineScheduler } from "./routines.js";
import { kickQueue, markRunningJobsInterrupted } from "./queue.js";
import { db } from "./db.js";
import { expirePendingOnBoot } from "./approvals.js";
import { startTelegramGateway, stopTelegramGateway } from "./telegram.js";
import { startDiscordGateway, stopDiscordGateway } from "./channels/discord.js";
import { startSlackGateway, stopSlackGateway } from "./channels/slack.js";
import { closeAllPythonSessions } from "./tools/python.js";
import { closeAllBrowsers } from "./tools/browser.js";

// SIGUSR1 makes node open its debugger in this process, and every command a bot runs has the same
// user as the server: a listener of our own keeps the debugger from ever opening (measured
// 2026-12-04: with a listener the signal is only an event, without one the debugger listened).
process.on("SIGUSR1", () => {});

assertSafeBinding(HOST, AUTH_ENABLED, ALLOW_UNAUTHENTICATED_PUBLIC);
ensureDirs();
seedExampleSkill();
seedDesktopSkill();
expirePendingOnBoot();
startTelegramGateway();
startDiscordGateway();
startSlackGateway();
import "./channels/email.js"; // registers email tools
import "./channels/phone.js";
import "./channels/payment.js"; // registers phone/SMS tools
wireDelegation();
startRoutineScheduler();
// orphaned 'running' jobs cannot survive a restart — mark interrupted so the operator can review partial effects before retrying
markRunningJobsInterrupted();
void kickQueue();
pruneState();
const pruneTimer = setInterval(pruneState, 24 * 60 * 60 * 1000);
pruneTimer.unref();
function pruneState(): void {
  const days = Number(process.env.STATE_RETENTION_DAYS ?? 30);
  const cutoff = Date.now() - days * 86_400_000;
  db.prepare("DELETE FROM queue_jobs WHERE finished_at IS NOT NULL AND finished_at < ?").run(cutoff);
  db.prepare("DELETE FROM audit_log WHERE created_at < ?").run(Date.now() - Math.max(days, 90) * 86_400_000);
  db.prepare("DELETE FROM notifications WHERE read_at IS NOT NULL AND created_at < ?").run(cutoff);
  // 미디어 프루닝 — 기존: browser 스크린샷·채팅 첨부가 영구 누적(디스크 고갈)
  try {
    for (const f of fs.readdirSync(MEDIA_DIR)) {
      const full = path.join(MEDIA_DIR, f);
      try {
        if (fs.statSync(full).mtimeMs < cutoff) fs.unlinkSync(full);
      } catch { /* 개별 파일 실패는 무시 */ }
    }
  } catch { /* media dir 없음 */ }
}

const app = new Hono();
app.use("*", async (c, next) => {
  await next();
  c.header("X-Content-Type-Options", "nosniff");
  c.header("X-Frame-Options", "DENY");
  c.header("Referrer-Policy", "no-referrer");
  c.header("Permissions-Policy", "camera=(), geolocation=()");
});
// Before anything else: a page on another site must not be able to talk to this server at all
// (see origin.ts). Requests that carry no Origin — curl, scripts — are not touched.
app.use("/api/*", async (c, next) => {
  if (!originAllowed({ origin: c.req.header("origin"), host: c.req.header("host"), fetchSite: c.req.header("sec-fetch-site") })) {
    return c.json({ error: "요청이 이 서버가 아닌 출처의 페이지에서 왔습니다. (cross-origin request refused)" }, 403);
  }
  await next();
});
app.use("/api/*", requireAuth);
app.route("/api", api);
app.onError((err, c) => {
  console.error(`[openbot] ${c.req.method} ${c.req.path} failed:`, err);
  return c.json({ error: "internal error", detail: err instanceof Error ? err.message : String(err) }, 500);
});
app.get("/ws-info", (c) => c.json({ ws: "/ws" }));

// production: serve the built web client
const webDist = resolveWebDist(import.meta.url);
if (fs.existsSync(webDist)) {
  const { serveStatic } = await import("@hono/node-server/serve-static");
  app.use("/*", serveStatic({ root: path.relative(process.cwd(), webDist) || "." }));
  app.get("*", (c) => {
    const index = path.join(webDist, "index.html");
    return c.html(fs.readFileSync(index, "utf8"));
  });
}

const server = serve(
  { fetch: app.fetch, port: PORT, hostname: HOST },
  (info) => {
    console.log(`[openbot] v${VERSION} listening on http://${HOST}:${info.port} (ws: /ws)${AUTH_ENABLED ? " [auth: token required]" : ""}`);
  if (!fs.existsSync(webDist)) {
    console.log(`[openbot] web client not built yet (${webDist}); run 'pnpm dev:web' for the dev server`);
  }
});

// The desktop shell starts this server and holds one end of a pipe to it. When the shell goes —
// crashed or killed — that end closes, and the server goes with it. It used to be left running on
// its port with nothing owning it, and the next launch of the shell attached to that one.
if (process.env.OPENBOT_EXIT_WITH_PARENT === "1") {
  process.stdin.resume();
  process.stdin.on("end", () => process.exit(0));
}

server.on("upgrade", handleUpgrade);

let shuttingDown = false;
async function gracefulShutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[openbot] received ${signal}, shutting down cleanly...`);
  const forceExit = setTimeout(() => process.exit(1), 5000);
  forceExit.unref();
  try {
    clearInterval(pruneTimer);
    stopRoutineScheduler();
    stopTelegramGateway();
    stopDiscordGateway();
    stopSlackGateway();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await closeWsServer();
    markRunningJobsInterrupted("서버 종료로 중단됨 — 완료된 도구 작업을 확인한 뒤 리뷰 후 재시도하세요");
    closeAllPythonSessions();
    await closeAllBrowsers();
    try {
      db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
      db.close();
    } catch { /* already closed */ }
  } finally {
    process.exit(0);
  }
}

process.on("SIGTERM", () => void gracefulShutdown("SIGTERM"));
process.on("SIGINT", () => void gracefulShutdown("SIGINT"));

function seedExampleSkill(): void {
  const dir = path.join(SKILLS_DIR, "web-research");
  const file = path.join(dir, "SKILL.md");
  if (fs.existsSync(file)) return;
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    file,
    `---
name: web-research
description: Fetch a URL and summarize what the page says, citing the title
---

# Web research

1. Use the browser.fetch tool with the URL.
2. Read the returned title and text.
3. Reply with: title, 3 key points, and any numbers worth keeping.
4. If the user asks to remember it, save a memory with memory.save.
`
  );
}

function seedDesktopSkill(): void {
  const file = path.join(SKILLS_DIR, "desktop-use", "SKILL.md");
  if (fs.existsSync(file)) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `---
name: desktop-use
description: Native desktop app control via agent-desktop (accessibility tree, headless). Use desktop tools to see and operate real apps.
---

# Desktop use (agent-desktop)

1. Observe first: desktop.list_apps \u2192 desktop.snapshot {app}. The snapshot returns refs (@snapshotId:eN) with roles, names and available_actions.
2. Act on a ref: desktop.act {action, ref}. Refs belong to their snapshot \u2014 if you get STALE_REF or AMBIGUOUS_TARGET, take a NEW snapshot and use its refs. Never guess a ref.
3. Verify: after acting, re-snapshot (or pass waitFor) and check the UI changed as intended before reporting success.
4. Dense apps: snapshot with skeleton:true first, then drill in with root.
5. 헤드리스가 기본이다 \u2014 화면 포인터는 움직이지 않는다. 사용자가 보고 있는 화면을 방해하지 않는다.
6. Prerequisites: agent-desktop installed (npm i -g agent-desktop) + macOS accessibility permission (agent-desktop permissions --guide).
`);
}
