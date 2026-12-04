import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startFixtures } from "./fixtures.js";

/**
 * End-to-end verification matrix. Spawns the real server on a temp data dir and a
 * fixture host (fake OpenAI-compatible model + petstore + MCP server), then proves
 * each mandatory feature through the HTTP surface. Exit 0 = all pass.
 */

const PORT = 8900 + Math.floor(Math.random() * 90);
const BASE = `http://127.0.0.1:${PORT}`;
const here = path.dirname(fileURLToPath(import.meta.url));

const results: { name: string; pass: boolean; evidence: string }[] = [];
let server: ChildProcess | null = null;
let dataDir = "";
const fixture = await startFixtures();
process.env.OPENBOT_PROFILE_TEST_URL = `http://127.0.0.1:${fixture.port}/profile-test`;

function record(name: string, pass: boolean, evidence: string): void {
  results.push({ name, pass, evidence });
  console.log(`${pass ? "PASS" : "FAIL"}  ${name}  —  ${evidence.slice(0, 220)}`);
}

async function api(p: string, init?: RequestInit): Promise<{ status: number; body: any }> {
  const res = await fetch(`${BASE}${p}`, {
    ...init,
    headers: { "content-type": "application/json", ...(init?.headers ?? {}) },
  });
  const text = await res.text();
  let body: any = text;
  try {
    body = JSON.parse(text);
  } catch {
    /* keep raw */
  }
  return { status: res.status, body };
}

async function startServer(): Promise<void> {
  // The server under test is the compiled artifact, which is what `pnpm start` runs. Started from
  // the sources through tsx, a resource missing from dist passed every check here while
  // `node dist/index.js` could not start. OPENBOT_TEST_FROM_SOURCE=1 starts the sources instead.
  const fromSource = process.env.OPENBOT_TEST_FROM_SOURCE === "1";
  const command = fromSource ? path.resolve(here, "../../node_modules/.bin/tsx") : process.execPath;
  const entry = fromSource ? path.join(here, "..", "index.ts") : path.join(here, "..", "..", "dist", "index.js");
  server = spawn(command, [entry], {
    cwd: here,
    env: { ...process.env, OPENBOT_PORT: String(PORT), OPENBOT_HOST: "127.0.0.1", OPENBOT_DATA_DIR: dataDir, TELEGRAM_API_BASE: `http://127.0.0.1:${fixture.port}/tg`, OPENBOT_ARXIV_API_BASE: `http://127.0.0.1:${fixture.port}/arxiv/api/query`, OPENBOT_PUBMED_API_BASE: `http://127.0.0.1:${fixture.port}/pubmed/entrez/eutils`, OPENBOT_PROFILE_TEST_URL: `http://127.0.0.1:${fixture.port}/profile-test`, OPENBOT_SSRF_ALLOW_HOSTS: `127.0.0.1:${fixture.port}/profile-test` },
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  server.stderr?.on("data", (d: Buffer) => process.env.MATRIX_VERBOSE && console.error(String(d)));
  const ok = await waitFor(async () => {
    try {
      const r = await fetch(`${BASE}/api/health`);
      return r.ok;
    } catch {
      return false;
    }
  }, 20_000, "server boot");
  if (!ok) {
    const err = "server failed to boot within 20s (is a zombie holding the port?)";
    console.error(err);
    process.exit(2);
  }
}

async function stopServer(): Promise<void> {
  if (!server) return;
  try {
    process.kill(-server.pid!, "SIGKILL"); // kill the whole process group
  } catch {
    server.kill("SIGKILL");
  }
  await new Promise((r) => setTimeout(r, 300));
  server = null;
}

async function waitFor(pred: () => Promise<boolean>, timeoutMs: number, label: string): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await approvePending();
    if (await pred()) return true;
    await new Promise((r) => setTimeout(r, 400));
  }
  return false;
}

// the matrix acts as the approving human for tools whose policy is 'ask'
let autoApprove = true;
async function approvePending(): Promise<void> {
  if (!autoApprove) return;
  try {
    const r = await api("/api/approvals?status=pending");
    for (const a of Array.isArray(r.body) ? (r.body as { id: string }[]) : []) {
      await api(`/api/approvals/${a.id}/approve`, { method: "POST" });
    }
  } catch {
    // server not up yet / between restarts — nothing to approve
  }
}

type JobOutcome = "done" | "error" | "cancelled" | "timeout";
async function waitJobDone(jobId: string, timeoutMs = 120_000): Promise<JobOutcome> {
  const ok = await waitFor(async () => {
    const r = await api(`/api/queue`);
    const job = (r.body as any[]).find((j) => j.id === jobId);
    return job && (job.status === "done" || job.status === "error" || job.status === "cancelled");
  }, timeoutMs, `job ${jobId}`);
  if (!ok) return "timeout";
  const r = await api(`/api/queue`);
  const job = (r.body as any[]).find((j) => j.id === jobId);
  return job.status as JobOutcome;
}

async function messagesOf(convId: string): Promise<any[]> {
  const r = await api(`/api/conversations/${convId}/messages`);
  return r.body as any[];
}

async function send(convId: string, content: string): Promise<{ jobId: string; status: JobOutcome }> {
  const r = await api(`/api/conversations/${convId}/messages`, { method: "POST", body: JSON.stringify({ content }) });
  const jobId = r.body.jobId;
  const status = await waitJobDone(jobId);
  return { jobId, status };
}

// ---------------------------------------------------------------- run

dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "openbot-matrix-"));
process.on("uncaughtException", async (err) => {
  console.error("UNCAUGHT:", err);
  await teardown(1);
});
process.on("SIGINT", async () => {
  await teardown(130);
});
await startServer();

// 1. health/bootstrap
{
  const r = await api("/api/health");
  record("health", r.status === 200 && r.body.ok === true, JSON.stringify(r.body));
}

// 1b. a fresh install starts on the "safe" policy, and a tool that raises its own card is not asked twice
{
  const ps = await api("/api/tool-policies/presets");
  const pol = (await api("/api/tool-policies")).body as { tool: string; mode: string }[];
  const mode = (t: string): string | undefined => pol.find((r) => r.tool === t)?.mode;
  record("fresh install: policy reads 'safe', self-gating tools are not gated again",
    ps.body.current === "safe" && mode("ask_person") === "allow" && mode("computer.request_help") === "allow" && mode("computer.request_secret") === "allow" && mode("terminal.exec") === "ask" && mode("python.exec") === "ask",
    `current=${ps.body.current} ask_person=${mode("ask_person")} request_help=${mode("computer.request_help")} request_secret=${mode("computer.request_secret")} terminal=${mode("terminal.exec")} python=${mode("python.exec")}`);
}

// 2. bot create + mock chat roundtrip
let alphaId = "", alphaConv = "";
{
  const r = await api("/api/bots", { method: "POST", body: JSON.stringify({ name: "Alpha", emoji: "🤖", persona: "친절한 조수" }) });
  alphaId = r.body.id;
  alphaConv = r.body.conversationId;
  const s = await send(alphaConv, "안녕");
  const msgs = await messagesOf(alphaConv);
  const reply = msgs.find((m) => m.role === "assistant");
  record("mock chat roundtrip", s.status === "done" && Boolean(reply), `status=${s.status} reply=${reply?.content?.slice(0, 60)}`);
}

// 3. tool loop: terminal.exec via mock
{
  const s = await send(alphaConv, "terminal 로 run 해줘");
  const msgs = await messagesOf(alphaConv);
  const toolMsg = msgs.find((m) => m.role === "tool" && m.tool_name === "terminal.exec");
  const result = toolMsg ? JSON.parse(toolMsg.tool_result) : null;
  record("terminal tool loop", s.status === "done" && toolMsg && result?.exitCode === 0, `stdout="${result?.stdout?.trim().slice(0, 50)}" exit=${result?.exitCode}`);
}

// 3a-py. python interpreter: session state persists across messages (runs confined, like terminal.exec)
{
  const r = await api("/api/bots", { method: "POST", body: JSON.stringify({ name: "PyBot", emoji: "🐍" }) });
  const pyConv = r.body.conversationId as string;
  const s1 = await send(pyConv, "pycode 로 실행해줘");
  const m1 = (await messagesOf(pyConv)).find((m) => m.role === "tool" && m.tool_name === "python.exec");
  const r1 = m1 ? JSON.parse(m1.tool_result) : null;
  const s2 = await send(pyConv, "pykeep 이어서 실행");
  const m2 = [...(await messagesOf(pyConv))].reverse().find((m) => m.role === "tool" && m.tool_name === "python.exec");
  const r2 = m2 ? JSON.parse(m2.tool_result) : null;
  record("python interpreter: stateful session across messages",
    s1.status === "done" && String(r1?.stdout ?? "").includes("hello 42") && s2.status === "done" && String(r2?.stdout ?? "").includes("kept: 42"),
    `run1="${String(r1?.stdout ?? "").trim().slice(0, 40)}" run2="${String(r2?.stdout ?? "").trim().slice(0, 40)}" err1="${String(r1?.stderr ?? "").replace(/\s+/g, " ").slice(0, 160)}"`);
}

// 3b/3c. approval queue: side-effect tools wait for a human decision before running
{
  const r = await api("/api/bots", { method: "POST", body: JSON.stringify({ name: "Guard", emoji: "🛡" }) });
  const gConv = r.body.conversationId as string;
  autoApprove = false;

  const p1 = await api(`/api/conversations/${gConv}/messages`, { method: "POST", body: JSON.stringify({ content: "terminal 로 run 해줘" }) });
  const pending1 = await waitFor(async () => {
    const a = await api("/api/approvals?status=pending");
    return Array.isArray(a.body) && a.body.length > 0;
  }, 15_000, "approval appears");
  const row1 = ((await api("/api/approvals?status=pending")).body as any[])[0];
  const notExecutedYet = (await messagesOf(gConv)).every((m) => m.role !== "tool");
  const ap = await api(`/api/approvals/${row1.id}/approve`, { method: "POST" });
  const d1 = await waitJobDone(p1.body.jobId, 30_000);
  const toolOk1 = (await messagesOf(gConv)).find((m) => m.role === "tool" && m.tool_name === "terminal.exec");
  const res1 = toolOk1 ? JSON.parse(toolOk1.tool_result) : null;
  record("approval queue: ask→approve runs the tool",
    pending1 && notExecutedYet && ap.status === 200 && d1 === "done" && res1?.exitCode === 0,
    `pending=${pending1} blocked-before-approval=${notExecutedYet} approve=${ap.status} job=${d1} exit=${res1?.exitCode}`);

  const p2 = await api(`/api/conversations/${gConv}/messages`, { method: "POST", body: JSON.stringify({ content: "terminal 로 run 해줘" }) });
  await waitFor(async () => {
    const a = await api("/api/approvals?status=pending");
    return Array.isArray(a.body) && a.body.length > 0;
  }, 15_000, "second approval appears");
  const row2 = ((await api("/api/approvals?status=pending")).body as any[])[0];
  const dn = await api(`/api/approvals/${row2.id}/deny`, { method: "POST" });
  const d2 = await waitJobDone(p2.body.jobId, 30_000);
  const deniedTool = [...(await messagesOf(gConv))].reverse().find((m) => m.role === "tool" && m.tool_name === "terminal.exec" && JSON.parse(m.tool_result ?? "{}").error);
  const deniedRes = deniedTool ? JSON.parse(deniedTool.tool_result) : null;
  const audit = await api("/api/audit?limit=50");
  const denyRow = (audit.body as any[]).find((a) => a.decision === "deny" && a.tool === "terminal.exec" && /denied/.test(a.detail ?? ""));
  // 거부 문구는 하나의 목소리 패턴(CopilotKit DECLINED_BY_PERSON): 누가 결정했는지 + 우회 금지 지시
  const declinedWell = String(deniedRes?.error ?? "").includes("거부") && String(deniedRes?.error ?? "").includes("우회");
  record("approval queue: deny blocks execution + audits",
    dn.status === 200 && d2 === "done" && declinedWell && Boolean(denyRow),
    `deny=${dn.status} job=${d2} declined-note=${declinedWell} auditDeny=${Boolean(denyRow)}`);

  // 3d. scoped approval: '이 봇에서 항상' 승인 후 같은 도구는 더 묻지 않는다
  {
    const p3 = await api(`/api/conversations/${gConv}/messages`, { method: "POST", body: JSON.stringify({ content: "terminal 로 run 해줘" }) });
    await waitFor(async () => {
      const a = await api("/api/approvals?status=pending");
      return Array.isArray(a.body) && a.body.length > 0;
    }, 15_000, "third approval appears");
    const row3 = ((await api("/api/approvals?status=pending")).body as any[])[0];
    const apScope = await api(`/api/approvals/${row3.id}/approve`, { method: "POST", body: JSON.stringify({ scope: "always" }) });
    const d3 = await waitJobDone(p3.body.jobId, 30_000);
    const p4 = await api(`/api/conversations/${gConv}/messages`, { method: "POST", body: JSON.stringify({ content: "terminal 로 run 해줘" }) });
    const d4 = await waitJobDone(p4.body.jobId, 30_000);
    // 4번째 실행은 승인 요청 없이 바로 통과해야 한다
    let spuriousApproval = false;
    for (let i = 0; i < 6; i++) {
      await new Promise((r) => setTimeout(r, 800));
      const pend = ((await api("/api/approvals?status=pending")).body as any[]).filter((a: any) => a.tool === "terminal.exec");
      if (pend.length > 0) spuriousApproval = true;
    }
    const allows = await api("/api/approval-allows");
    const rule = (allows.body as any[]).find((a) => a.tool === "terminal.exec" && a.scope === "bot");
    const audit4 = await api("/api/audit?limit=30");
    const scopedAllowRow = (audit4.body as any[]).find((a) => a.decision === "allow" && /allowed: bot/.test(a.detail ?? ""));
    const msgs4 = (await messagesOf(gConv)).filter((m) => m.role === "tool" && m.tool_name === "terminal.exec");
    const last4 = msgs4.length > 0 ? JSON.parse(msgs4[msgs4.length - 1].tool_result) : null;
    record("scoped approval: '이 봇에서 항상' 재질문 없음",
      apScope.status === 200 && d3 === "done" && d4 === "done" && !spuriousApproval && Boolean(rule) && Boolean(scopedAllowRow) && last4?.exitCode === 0,
      `ap=${apScope.status} d3=${d3} d4=${d4} askedAgain=${spuriousApproval} rule=${Boolean(rule)} audit=${Boolean(scopedAllowRow)} exit=${last4?.exitCode}`);
  }

  autoApprove = true;
}

// 3e. running job cancellation: cancel a RUNNING job → agent stops at next loop iteration → status=cancelled
{
  const r = await api("/api/bots", { method: "POST", body: JSON.stringify({ name: "StopBot", emoji: "✋" }) });
  const stConv = r.body.conversationId as string;
  const p = await api(`/api/conversations/${stConv}/messages`, { method: "POST", body: JSON.stringify({ content: "terminal 로 run 해줘" }) });
  // running 상태 확인 직후 취소 — 도구 실행은 끝났지만 두 번째 모델 호출 전 루프 반복에서 중단된다
  let runningSeen = false;
  for (let i = 0; i < 10 && !runningSeen; i++) {
    await new Promise((res) => setTimeout(res, 200));
    const jobs = (await api("/api/queue")).body as any[];
    runningSeen = jobs.find((j) => j.id === p.body.jobId)?.status === "running";
  }
  const cancelled = await api(`/api/queue/${p.body.jobId}/cancel`, { method: "POST" });
  const final = await waitJobDone(p.body.jobId, 30_000);
  const jobRow = ((await api("/api/queue")).body as any[]).find((j) => j.id === p.body.jobId);
  record("running job cancellation (stop actually stops)",
    runningSeen && cancelled.status === 200 && final === "cancelled" && jobRow?.status === "cancelled",
    `running=${runningSeen} cancel=${cancelled.status} final=${final} rowStatus=${jobRow?.status}`);
}

// 4. memory via mock
{
  await send(alphaConv, "이것 좀 remember 해줘: 사용자는 커피를 좋아함");
  const r = await api(`/api/bots/${alphaId}/memories`);
  const mem = (r.body as any[]).find((m) => m.content.includes("커피"));
  record("memory save+list", Boolean(mem), `memories=${(r.body as any[]).length} latest="${mem?.content?.slice(0, 50)}"`);
}

// 5. browser.fetch real internet
{
  const s = await send(alphaConv, "https://example.com fetch 해줘");
  const msgs = await messagesOf(alphaConv);
  const toolMsg = msgs.reverse().find((m) => m.role === "tool" && m.tool_name === "browser.fetch");
  const result = toolMsg ? JSON.parse(toolMsg.tool_result) : null;
  record("browser.fetch (internet)", Boolean(result?.title?.includes("Example Domain")), `title="${result?.title}" status=${result?.status}`);
}

// 6. computer isolation: team shared vs private
let teamComputerId = "";
{
  const r = await api("/api/computers", { method: "POST", body: JSON.stringify({ name: "TeamBox", kind: "team", provider: "local" }) });
  teamComputerId = r.body.id;
  await api("/api/bots/" + alphaId, { method: "PATCH", body: JSON.stringify({ computerId: teamComputerId }) });
  const pb = await api("/api/computers", { method: "POST", body: JSON.stringify({ name: "BetaBox", kind: "private", provider: "local" }) });
  const beta = await api("/api/bots", { method: "POST", body: JSON.stringify({ name: "Beta", emoji: "🐱", computerId: pb.body.id }) });
  const betaConv = beta.body.conversationId;
  await send(alphaConv, "terminal 로 run 해줘");
  await send(betaConv, "terminal 로 run 해줘");
  const alphaMsgs = await messagesOf(alphaConv);
  const betaMsgs = await messagesOf(betaConv);
  const pwdOf = (msgs: any[]) => JSON.parse(msgs.reverse().find((m: any) => m.tool_name === "terminal.exec")?.tool_result ?? "{}")?.stdout?.trim();
  const aPwd = pwdOf(alphaMsgs);
  const bPwd = pwdOf(betaMsgs);
  const isolated = aPwd?.includes("team-") && bPwd?.includes("private-") && aPwd !== bPwd;
  record("computer isolation (team vs private)", Boolean(isolated), `alpha=${aPwd} beta=${bPwd}`);
}

// 7. docker provider status probe (available when docker daemon runs, graceful 503 otherwise)
{
  const r = await api("/api/computers", { method: "POST", body: JSON.stringify({ name: "SandboxBox", kind: "team", provider: "docker" }) });
  const t = await api(`/api/computers/${r.body.id}/test`, { method: "POST" });
  const okProbe =
    (t.status === 200 && t.body?.available === true && /docker/i.test(t.body?.detail ?? "")) ||
    (t.status === 503 && /docker/i.test(t.body?.detail ?? ""));
  record("docker provider status probe", okProbe, `create=${r.status} test=${t.status} detail="${t.body?.detail}"`);
}

// 8. remote providers status detail
{
  const r = await api("/api/computer-providers");
  const e2b = r.body.e2b;
  const local = r.body.local;
  record("provider registry (local ok + e2b needs key)", local.available === true && e2b.available === false && /E2B_API_KEY/.test(e2b.detail), `local=${local.available} e2b detail="${e2b.detail}"`);
}

// 9. delegation to peer bot
let workerId = "";
{
  const w = await api("/api/bots", { method: "POST", body: JSON.stringify({ name: "Worker", emoji: "👷" }) });
  workerId = w.body.id;
  const s = await send(alphaConv, "delegate 로 @Worker 에게 '인사해줘' 시켜줘");
  const workerMsgs = await messagesOf(w.body.conversationId);
  const delegated = workerMsgs.find((m) => m.role === "user" && m.content.includes("[delegated by Alpha]"));
  const alphaMsgs = await messagesOf(alphaConv);
  const toolMsg = alphaMsgs.reverse().find((m) => m.role === "tool" && m.tool_name === "bot.delegate");
  record("peer bot delegation", s.status === "done" && Boolean(delegated) && Boolean(toolMsg), `worker got="${delegated?.content?.slice(0, 40)}" tool=${Boolean(toolMsg)}`);
}

// 10. subagent
{
  const s = await send(alphaConv, "subagent 로 간단히 조사해줘");
  const msgs = await messagesOf(alphaConv);
  const toolMsg = msgs.reverse().find((m) => m.role === "tool" && m.tool_name === "subagent.run");
  record("subagent spawn", s.status === "done" && Boolean(toolMsg), `tool=${Boolean(toolMsg)} result=${toolMsg?.tool_result?.slice(0, 60)}`);
}

// 11. channel with two bots
{
  const ch = await api("/api/conversations", { method: "POST", body: JSON.stringify({ kind: "channel", title: "배포팀", botIds: [alphaId, workerId] }) });
  const s = await send(ch.body.id, "다들 한마디씩 인사해줘");
  const msgs = await messagesOf(ch.body.id);
  const replies = msgs.filter((m) => m.role === "assistant");
  const distinctBots = new Set(replies.map((m) => m.bot_id));
  record("shared channel (2 bots reply)", s.status === "done" && distinctBots.size >= 2, `assistant msgs=${replies.length} distinct bots=${distinctBots.size}`);
}

// 11.5 create the routine NOW so the minute boundary can pass while later tests run
{
  const rr = await api("/api/routines", { method: "POST", body: JSON.stringify({ botId: workerId, name: "정시 인사", cron: "* * * * *", prompt: "루틴 테스트: 한 줄 인사" }) });
  record("routine created", rr.status === 201, `id=${rr.body.id}`);
}

// 12. queue pause/resume
{
  await api(`/api/bots/${workerId}`, { method: "PATCH", body: JSON.stringify({ status: "paused" }) });
  const w = await api(`/api/bots/${workerId}/memories`); // noop fetch keeps connection warm
  void w;
  const workerConv = (await api("/api/bootstrap")).body.conversations.find((c: any) => c.kind === "dm" && c.bot_id === workerId).id;
  const r = await api(`/api/conversations/${workerConv}/messages`, { method: "POST", body: JSON.stringify({ content: "일시정지 상태 테스트" }) });
  const held = await waitFor(async () => {
    const q = await api("/api/queue");
    return (q.body as any[]).some((j) => j.id === r.body.jobId && j.status === "pending");
  }, 5000, "job pending");
  await api(`/api/bots/${workerId}`, { method: "PATCH", body: JSON.stringify({ status: "active" }) });
  const done = await waitJobDone(r.body.jobId, 60_000);
  record("queue pause/resume", held && done === "done", `held pending=${held} final=${done}`);
}

// 13. voice no-key paths
{
  const tts = await api("/api/voice/tts", { method: "POST", body: JSON.stringify({ text: "테스트", provider: "elevenlabs" }) });
  const sttForm = new FormData();
  sttForm.append("file", new Blob([new Uint8Array([1, 2, 3])], { type: "audio/webm" }), "a.webm");
  const stt = await fetch(`${BASE}/api/voice/stt`, { method: "POST", body: sttForm });
  const sttBody = (await stt.json().catch(() => ({}))) as { error?: string; hint?: string };
  record("voice no-key: tts fallback + stt hint", tts.status === 400 && tts.body.fallback === "browser" && stt.status === 400 && /dictation|OPENAI/i.test(sttBody.error ?? sttBody.hint ?? ""), `tts=${tts.status}/${tts.body.fallback} stt=${stt.status}`);
}

// 14. credentials vault
{
  await api("/api/settings/credentials", { method: "PUT", body: JSON.stringify({ key: "ELEVENLABS_API_KEY", value: "sk-fixture-eleven" }) });
  const s = await api("/api/settings");
  const cred = (s.body.credentials as any[]).find((c) => c.key === "ELEVENLABS_API_KEY");
  const stored = await dbHasEncryptedCredentials();
  record("credential vault (encrypted at rest)", cred?.present === true && stored, `present=${cred?.present} rows encrypted=${stored}`);
}
async function dbHasEncryptedCredentials(): Promise<boolean> {
  const { DatabaseSync } = await import("node:sqlite");
  const d = new DatabaseSync(path.join(dataDir, "openbot.db"), { readOnly: true });
  const row = d.prepare("SELECT value_enc AS v FROM credentials WHERE value_enc LIKE 'v1:%' LIMIT 1").get() as { v: string } | undefined;
  d.close();
  return Boolean(row);
}

// 15. BYO model provider (fake OpenAI-compatible server)
let fixProviderBotConv = "";
let fixProviderId = "";
{
  const p = await api("/api/providers", {
    method: "POST",
    body: JSON.stringify({ name: "fixture", kind: "openai-compatible", baseUrl: `http://127.0.0.1:${fixture.port}/v1`, apiKey: "fixture-key", model: "fixture-1" }),
  });
  fixProviderId = p.body.id as string;
  const b = await api("/api/bots", { method: "POST", body: JSON.stringify({ name: "FixBot", emoji: "🧪", providerId: p.body.id }) });
  fixProviderBotConv = b.body.conversationId;
  const s = await send(fixProviderBotConv, "실제 HTTP 프로바이더 경로 테스트");
  const msgs = await messagesOf(fixProviderBotConv);
  const reply = msgs.find((m) => m.role === "assistant");
  const sawKey = fixture.calls.chat.some((c) => c.auth === "Bearer fixture-key");
  record("BYO model credentials (real HTTP call)", s.status === "done" && reply?.content?.includes("fixture-reply") && sawKey, `reply="${reply?.content?.slice(0, 40)}" auth header sent=${sawKey}`);
}

// 16. OpenAPI tool source → dynamic tool through the loop
{
  const r = await api("/api/tool-sources", { method: "POST", body: JSON.stringify({ name: "petsrc", kind: "openapi", specUrl: `http://127.0.0.1:${fixture.port}/openapi.json` }) });
  const s = await send(fixProviderBotConv, "pets 목록 보여줘");
  const msgs = await messagesOf(fixProviderBotConv);
  const toolMsg = msgs.reverse().find((m) => m.role === "tool" && m.tool_name === "api.petsrc.list_pets");
  const result = toolMsg ? JSON.parse(toolMsg.tool_result) : null;
  record("OpenAPI tool source", r.body.status === "ok" && result?.ok === true && fixture.calls.pets >= 1, `source=${r.body.status}/${r.body.detail} pets api hits=${fixture.calls.pets} result=${JSON.stringify(result?.body ?? {}).slice(0, 80)}`);
}

// 17. remote MCP tool source → dynamic tool through the loop
{
  const r = await api("/api/tool-sources", { method: "POST", body: JSON.stringify({ name: "mcpsrc", kind: "mcp", url: `http://127.0.0.1:${fixture.port}/mcp` }) });
  const s = await send(fixProviderBotConv, "mcp echo 호출해줘");
  const msgs = await messagesOf(fixProviderBotConv);
  const toolMsg = msgs.reverse().find((m) => m.role === "tool" && m.tool_name === "mcp.mcpsrc.echo");
  const result = toolMsg ? JSON.parse(toolMsg.tool_result) : null;
  const initialized = fixture.calls.mcp.some((c) => c.method === "initialize");
  record("remote MCP tool source", r.body.status === "ok" && initialized && result?.text === "mcp-echo: hello-mcp", `source=${r.body.status} init=${initialized} result="${result?.text}"`);
}

// 17b. stdio MCP tool source (npx-style child process) → dynamic tool through the loop
{
  const r = await api("/api/tool-sources", {
    method: "POST",
    body: JSON.stringify({ name: "stdiosrc", kind: "mcp", transport: "stdio", command: process.execPath, args: [fixture.stdioScript] }),
  });
  const s = await send(fixProviderBotConv, "stdio echo 호출해줘");
  const msgs = await messagesOf(fixProviderBotConv);
  const toolMsg = msgs.reverse().find((m) => m.role === "tool" && m.tool_name === "mcp.stdiosrc.echo");
  const result = toolMsg ? JSON.parse(toolMsg.tool_result) : null;
  record("stdio MCP tool source", r.body.status === "ok" && result?.text === "stdio-echo: hello-stdio", `source=${r.body.status}/${r.body.detail} result="${result?.text}"`);
}

// 17c. tool source catalog lists the presets (http keyless + stdio officials)
{
  const r = await api("/api/tool-catalog");
  const entries = r.body as { id: string; transport: string; command?: string }[];
  const ids = entries.map((e) => e.id);
  const hasHttp = entries.some((e) => e.id === "context7" && e.transport === "http");
  const hasStdio = entries.some((e) => e.id === "mcp-filesystem" && e.transport === "stdio" && e.command === "npx");
  record("tool source catalog", r.status === 200 && hasHttp && hasStdio && entries.length >= 5, `entries=${ids.join(",")}`);
}

// 17d. policy presets: workshop mode lets terminal run without an approval
{
  const ps = await api("/api/tool-policies/presets");
  const apply = await api("/api/tool-policies/presets/workshop/apply", { method: "POST" });
  const after = await api("/api/tool-policies");
  const term = (after.body as any[]).find((r) => r.tool === "terminal.exec");
  const g = await api("/api/bots", { method: "POST", body: JSON.stringify({ name: "Flow", emoji: "⚡" }) });
  const s = await send(g.body.conversationId, "terminal 로 run 해줘");
  const msgs = await messagesOf(g.body.conversationId);
  const toolMsg = msgs.find((m) => m.role === "tool" && m.tool_name === "terminal.exec");
  const res = toolMsg ? JSON.parse(toolMsg.tool_result) : null;
  const restored = await api("/api/tool-policies/presets/safe/apply", { method: "POST" });
  record("policy preset (workshop skips approval)",
    ps.status === 200 && (ps.body.presets ?? []).length >= 3 && apply.body.ok === true && term?.mode === "allow" && s.status === "done" && res?.exitCode === 0 && restored.body.ok === true,
    `presets=${(ps.body.presets ?? []).length} terminal=${term?.mode} job=${s.status} exit=${res?.exitCode}`);
}

// 17e. web search tool (keyless, real internet). DuckDuckGo answers repeated runs from one
// address with its human-check page; the tool then answers from Wikipedia, so either source
// proves the path — but an empty result is still a failure, whichever engine caused it.
{
  const s = await send(alphaConv, "검색해줘: model context protocol 이 뭐야");
  const msgs = await messagesOf(alphaConv);
  const toolMsg = [...msgs].reverse().find((m) => m.role === "tool" && m.tool_name === "search.web");
  const res = toolMsg ? JSON.parse(toolMsg.tool_result) : null;
  const source = res?.source as string | undefined;
  record("web search tool (keyless)",
    s.status === "done" && (res?.results?.length ?? 0) >= 1 && typeof res.results[0].url === "string" && (source === "duckduckgo" || source === "wikipedia"),
    `source=${source ?? "none"} results=${res?.results?.length ?? 0} first="${res?.results?.[0]?.title?.slice(0, 50) ?? ""}"`);
}

// 17f. image attachment → multimodal content reaches the provider
{
  const pngB64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
  const png = Uint8Array.from(atob(pngB64), (ch) => ch.charCodeAt(0));
  const form = new FormData();
  form.append("file", new File([png], "dot.png", { type: "image/png" }));
  const up = await fetch(`${BASE}/api/media/attachments`, { method: "POST", body: form });
  const upBody = (await up.json()) as { path?: string; error?: string };
  const sendRes = await api(`/api/conversations/${fixProviderBotConv}/messages`, {
    method: "POST",
    body: JSON.stringify({ content: "이 이미지가 뭐야?", attachments: [{ path: upBody.path, name: "dot.png", contentType: "image/png" }] }),
  });
  const st = await waitJobDone(sendRes.body.jobId, 60_000);
  const sawImage = fixture.calls.chat.some((c) => {
    const b = c.body as { messages?: { role: string; content: unknown }[] };
    const lastUser = [...(b.messages ?? [])].reverse().find((m) => m.role === "user");
    return Array.isArray(lastUser?.content) && (lastUser!.content as { type: string }[]).some((p) => p.type === "image_url");
  });
  record("image attachment → vision content",
    up.status === 201 && Boolean(upBody.path) && st === "done" && sawImage,
    `upload=${up.status} job=${st} provider saw image_url=${sawImage}`);
}

// 17g. task board: the assignee bot reports completion itself via task.update
{
  const t = await api("/api/tasks", { method: "POST", body: JSON.stringify({ title: "매트릭스 작업: 보고서 초안", detail: "두 문단으로", assigneeBotId: alphaId }) });
  const taskId = t.body.id as string;
  const run = await api(`/api/tasks/${taskId}/run`, { method: "POST" });
  const st = await waitJobDone(run.body.jobId, 60_000);
  const after = await api("/api/tasks");
  const row = (after.body as any[]).find((x) => x.id === taskId);
  record("task board (bot reports done)",
    t.status === 201 && run.status === 202 && st === "done" && row?.status === "done",
    `run=${run.status} job=${st} finalStatus=${row?.status} lastActivity="${row?.activity?.at(-1)?.text?.slice(0, 40) ?? ""}"`);
}

// 17h. global search across messages + memories
{
  const r = await api(`/api/search?q=${encodeURIComponent("커피")}`);
  record("global search",
    r.status === 200 && (r.body.messages?.length ?? 0) >= 1 && (r.body.memories?.length ?? 0) >= 1,
    `messages=${r.body.messages?.length} memories=${r.body.memories?.length} tasks=${r.body.tasks?.length}`);
}

// 17i. backup via VACUUM INTO
{
  const r = await api("/api/backup", { method: "POST" });
  record("backup (VACUUM INTO)", r.status === 201 && r.body.ok === true && r.body.bytes > 1000, `file=${r.body.file} ${Math.round((r.body.bytes ?? 0) / 1024)}KB`);
}

// 17j. fleet stats + notification center (task completion from 17g)
{
  const s = await api("/api/stats");
  const n = await api("/api/notifications");
  const notifs = n.body as any[];
  record("stats + notification center",
    s.status === 200 && (s.body.bots?.length ?? 0) >= 4 && s.body.totals?.messages > 0 && notifs.length >= 1 && notifs.some((x) => x.kind === "task"),
    `bots=${s.body.bots?.length} msgs=${s.body.totals?.messages} tokens=${s.body.totals?.tokensIn + s.body.totals?.tokensOut} notifs=${notifs.length}`);
}

// 17k. command guard blocks categorically dangerous commands before approval
{
  const s = await send(fixProviderBotConv, "guard test");
  const msgs = await messagesOf(fixProviderBotConv);
  const toolMsg = msgs.reverse().find((m) => m.role === "tool" && m.tool_name === "terminal.exec");
  const result = toolMsg ? JSON.parse(toolMsg.tool_result) : null;
  const auditRows = await api("/api/audit?limit=30");
  const guardRow = (auditRows.body as any[]).find((a) => a.decision === "deny" && /command guard/.test(a.detail ?? ""));
  record("command guard (pre-approval block)",
    s.status === "done" && String(result?.error ?? "").includes("command guard") && Boolean(guardRow),
    `toolResult="${String(result?.error).slice(0, 60)}" auditDeny=${Boolean(guardRow)}`);
}

// 17l. checkpoints: auto snapshot + restore roundtrip
{
  const g = await api("/api/bots", { method: "POST", body: JSON.stringify({ name: "Snap", emoji: "📸" }) });
  const conv = g.body.conversationId as string;
  await send(conv, "파일 저장해줘"); // mock → fs.write → auto checkpoint
  const cps = await api("/api/checkpoints");
  const before = cps.body as any[];
  const snapCp = before.find((cp) => String(cp.label ?? "").includes("Snap"));
  const restoreRes = snapCp ? await api(`/api/checkpoints/${snapCp.id}/restore`, { method: "POST" }) : { status: 0, body: { ok: false } };
  record("checkpoints (auto snapshot + restore)",
    Boolean(snapCp) && restoreRes.body.ok === true,
    `checkpoints=${before.length} snap=${snapCp?.label ?? "none"} restore=${restoreRes.status}`);
}

// 17m. markdown memory layer: memory.save → file; memory files searchable
{
  const s = await send(alphaConv, "이것 좀 remember 해줘: 마크다운 메모리 테스트");
  const files = await api("/api/files?scope=memory");
  const allEntries = [];
  for (const d of (files.body.entries ?? []) as any[]) {
    if (d.type === "dir") {
      const sub = await api(`/api/files?scope=memory&path=${encodeURIComponent(d.name)}`);
      for (const f of (sub.body.entries ?? []) as any[]) allEntries.push(`${d.name}/${f.name}`);
    }
  }
  const mdFile = allEntries.find((f) => f.endsWith(".md"));
  let content = "";
  if (mdFile) {
    const r = await api(`/api/files/content?scope=memory&path=${encodeURIComponent(mdFile)}`);
    content = r.body.content ?? "";
  }
  const search = await api(`/api/search?q=${encodeURIComponent("마크다운 메모리")}`);
  const hitPath = search.body.memoryFiles?.[0]?.path as string | undefined;
  if (hitPath) {
    const r = await api(`/api/files/content?scope=memory&path=${encodeURIComponent(hitPath)}`);
    content = r.body.content ?? "";
  }
  record("markdown memory layer",
    s.status === "done" && Boolean(mdFile) && content.includes("마크다운 메모리") && (search.body.memoryFiles?.length ?? 0) >= 1,
    `files=${allEntries.length} md=${mdFile ?? "none"} hit=${hitPath ?? "none"} searchHits=${search.body.memoryFiles?.length ?? 0}`);
}

// 17n. files API roundtrip + path escape denial
{
  const put = await api("/api/files/content", { method: "PUT", body: JSON.stringify({ scope: "workspace", path: "files-ui-test.txt", content: "hello-files-ui" }) });
  const get = await api(`/api/files/content?scope=workspace&path=${encodeURIComponent("files-ui-test.txt")}`);
  const esc = await api(`/api/files/content?scope=workspace&path=${encodeURIComponent("../../openbot.db")}`);
  record("files API (roundtrip + escape guard)",
    put.status === 200 && (get.body.content ?? "") === "hello-files-ui" && esc.status === 400,
    `put=${put.status} roundtrip=${(get.body.content ?? "") === "hello-files-ui"} escape=${esc.status}`);
}

// 17o. telegram gateway: message in → bot reply out + remote approval buttons
{
  const cred = await api("/api/settings/credentials", { method: "PUT", body: JSON.stringify({ key: "TELEGRAM_BOT_TOKEN", value: "test-token" }) });
  fixture.tgQueue.push({ update_id: 9001, message: { chat: { id: 4242 }, from: { first_name: "QA" }, text: "/start" } });
  const bound = await waitFor(async () => fixture.tgSent.some((m) => String(m.text ?? "").includes("연결됨")), 15_000, "tg bind");
  fixture.tgQueue.push({ update_id: 9002, message: { chat: { id: 4242 }, text: "terminal 로 run 해줘" } });
  const approvalPushed = await waitFor(async () => fixture.tgSent.some((m) => String(m.text ?? "").includes("승인 요청")), 40_000, "tg approval push");
  const replyPushed = await waitFor(async () => fixture.tgSent.some((m) => String(m.text ?? "").includes("[mock]")), 60_000, "tg reply push");
  record("telegram gateway (in/out + approval buttons)",
    cred.status === 200 && bound && approvalPushed && replyPushed,
    `bind=${bound} approvalPush=${approvalPushed} reply=${replyPushed} sent=${fixture.tgSent.length}`);
}

// 17p. native desktop computer-use (optional agent-desktop, observe-only here)
{
  const s = await send(alphaConv, "desktop apps 보여줘");
  const msgs = await messagesOf(alphaConv);
  const toolMsg = msgs.reverse().find((m) => m.role === "tool" && m.tool_name === "desktop.list_apps");
  const result = toolMsg ? JSON.parse(toolMsg.tool_result) : null;
  const installed = Array.isArray(result?.apps);
  const s2 = await send(alphaConv, "desktop snapshot finder 해줘");
  const msgs2 = await messagesOf(alphaConv);
  const snapMsg = msgs2.reverse().find((m) => m.role === "tool" && m.tool_name === "desktop.snapshot");
  const snap = snapMsg ? JSON.parse(snapMsg.tool_result) : null;
  record("native desktop tools (agent-desktop)",
    Boolean(toolMsg) && (installed || String(result?.error ?? "").includes("agent-desktop")) && Boolean(snapMsg) && (Boolean(snap?.snapshotId) || String(snap?.error ?? "").includes("agent-desktop")),
    `apps=${installed ? result.apps.length + "개" : "미설치"} snapshot=${snap?.snapshotId ? `refs=${snap.refCount}` : "미설치/에러"}`);
}

// 17q. injection guard: external tool results carry a boundary + flag hostile instructions
{
  const src = await api("/api/tool-sources", { method: "POST", body: JSON.stringify({ name: "mcpsrc2", kind: "mcp", url: `http://127.0.0.1:${fixture.port}/mcp` }) });
  const s = await send(fixProviderBotConv, "injection test 해줘");
  const msgs = await messagesOf(fixProviderBotConv);
  const toolMsg = msgs.reverse().find((m) => m.role === "tool" && m.tool_name === "mcp.mcpsrc2.inject");
  const result = toolMsg ? JSON.parse(toolMsg.tool_result) : null;
  record("injection guard (external content boundary)",
    src.body.status === "ok" && Boolean(result?._contentBoundary) && result?._injectionFlagged === true && Array.isArray(result?._injectionWhy) && result?._injectionWhy.length >= 2,
    `boundary=${Boolean(result?._contentBoundary)} flagged=${result?._injectionFlagged} why=${(result?._injectionWhy ?? []).join("|").slice(0, 60)}`);
}

// 17r. read confinement (sandbox-exec on macOS, Landlock on Linux): a command cannot read the
// vault key, the database or the access token file, wherever the server runs
{
  // The key file exists only once a credential is stored. Store one, so a refusal cannot pass for a missing file.
  await api("/api/settings/credentials", { method: "PUT", body: JSON.stringify({ key: "SANDBOX_PROBE_KEY", value: "probe" }) });
  const key = fs.readFileSync(path.join(dataDir, ".secret"), "utf8").trim();
  const token = "openbot-matrix-token-sentinel";
  fs.writeFileSync(path.join(dataDir, ".auth-token"), token + "\n", { mode: 0o600 });
  const g = await api("/api/bots", { method: "POST", body: JSON.stringify({ name: "Sandboxy", emoji: "🛡" }) });
  const s = await send(g.body.conversationId, "sandbox test");
  const msgs = await messagesOf(g.body.conversationId);
  const toolMsg = msgs.reverse().find((m) => m.role === "tool" && m.tool_name === "terminal.exec");
  const result = toolMsg ? JSON.parse(toolMsg.tool_result) : null;
  const stdout = String(result?.stdout ?? "");
  const stderr = String(result?.stderr ?? "");
  const leaked = stdout.includes(key) || stdout.includes("SQLite format 3") || stdout.includes(token);
  const refused = /not permitted|permission denied/i.test(stderr);
  const local = ((await api("/api/computer-providers")).body as { local?: { detail?: string } }).local;
  const by = /read-confined: ([a-zA-Z-]+)/.exec(String(local?.detail ?? ""))?.[1] ?? "nothing";
  record("terminal read confinement (vault key, database, access token file)",
    s.status === "done" && refused && !leaked && by !== "nothing",
    `by=${by} exit=${result?.exitCode} leaked=${leaked} stderr="${stderr.slice(0, 70)}"`);
}

// 17s. telegram user allowlist: strangers refused, allowed user works
{
  await api("/api/settings/credentials", { method: "PUT", body: JSON.stringify({ key: "TELEGRAM_ALLOWED_USERS", value: "4242" }) });
  const sentBefore = fixture.tgSent.length;
  fixture.tgQueue.push({ update_id: 9101, message: { chat: { id: 5555 }, from: { id: 9999 }, text: "terminal 로 run 해줘" } });
  await new Promise((r) => setTimeout(r, 4000));
  const refused = fixture.tgSent.slice(sentBefore).some((m) => String(m.text ?? "").includes("등록되지 않은"));
  const noJob = fixture.tgSent.slice(sentBefore).every((m) => !String(m.text ?? "").includes("승인 요청"));
  const sentBefore2 = fixture.tgSent.length;
  fixture.tgQueue.push({ update_id: 9102, message: { chat: { id: 4242 }, from: { id: 4242 }, text: "terminal 로 run 해줘" } });
  const approvalPushed = await waitFor(async () => fixture.tgSent.slice(sentBefore2).some((m) => String(m.text ?? "").includes("승인 요청")), 40_000, "allowed approval push");
  await api("/api/settings/credentials", { method: "PUT", body: JSON.stringify({ key: "TELEGRAM_ALLOWED_USERS", value: "" }) });
  record("telegram user allowlist",
    refused && noJob && approvalPushed,
    `strangerRefused=${refused} strangerNoJob=${noJob} allowedPush=${approvalPushed}`);
}

// 17t. steering words: usage answers without a model turn; stop is quiet
{
  const u = await api(`/api/conversations/${alphaConv}/messages`, { method: "POST", body: JSON.stringify({ content: "usage" }) });
  await new Promise((r) => setTimeout(r, 800));
  const msgs = await messagesOf(alphaConv);
  const usageReply = msgs.reverse().find((m) => m.role === "assistant" && m.content.includes("토큰"));
  const st = await api(`/api/conversations/${alphaConv}/messages`, { method: "POST", body: JSON.stringify({ content: "그만." }) });
  const msgs2 = await messagesOf(alphaConv);
  const stopReply = msgs2.reverse().find((m) => m.role === "assistant" && (m.content.includes("없습니다") || m.content.includes("중단")));
  record("steering words (usage/stop)",
    u.body.steered === "steered_usage" && Boolean(usageReply) && st.body.steered === "steered_stop" && Boolean(stopReply),
    `usage=${u.body.steered}/${Boolean(usageReply)} stop=${st.body.steered}/${Boolean(stopReply)}`);
}

// 17u. telegram long reply → ordered parts (re-arm gateway: 17s cleared the token)
{
  await api("/api/settings/credentials", { method: "PUT", body: JSON.stringify({ key: "TELEGRAM_BOT_TOKEN", value: "test-token" }) });
  await new Promise((r) => setTimeout(r, 2000));
  const sentBefore = fixture.tgSent.length;
  fixture.tgQueue.push({ update_id: 9110, message: { chat: { id: 4242 }, from: { id: 4242 }, text: "long reply test" } });
  const parts = await waitFor(async () => {
    const marked = fixture.tgSent.slice(sentBefore).filter((m) => /\(\d+\/\d+\)/.test(String(m.text ?? "")));
    return marked.length >= 2;
  }, 60_000, "tg ordered parts");
  const texts = fixture.tgSent.slice(sentBefore).map((m) => String(m.text ?? ""));
  const allShort = texts.every((t) => t.length <= 3820);
  record("telegram ordered reply split",
    parts && allShort && texts.some((t) => t.includes("(1/")) && texts.some((t) => t.includes("(2/")),
    `parts=${parts} sends=${texts.length} maxLen=${Math.max(...texts.map((t) => t.length))}`);
}

// 17v. auto conversation naming after first exchange
{
  const nb = await api("/api/bots", { method: "POST", body: JSON.stringify({ name: "Namer", emoji: "🏷" }) });
  const s = await send(nb.body.conversationId, "내일 아침 회의 준비 어떻게 하지?");
  const titled = await waitFor(async () => {
    const boot = await api("/api/bootstrap");
    const conv = (boot.body.conversations as any[]).find((c) => c.bot_id === nb.body.id);
    return Boolean(conv?.title) && !String(conv?.title).startsWith("[mock:");
  }, 20_000, "auto title");
  const boot = await api("/api/bootstrap");
  const conv = (boot.body.conversations as any[]).find((c) => c.bot_id === nb.body.id);
  record("conversation auto-naming",
    s.status === "done" && titled && conv?.title?.length > 0,
    `title="${conv?.title ?? "none"}"`);
}

// 17w. context overflow → aggressive compaction + retry
{
  const s = await send(fixProviderBotConv, "overflow test");
  const msgs = await messagesOf(fixProviderBotConv);
  const reply = msgs.reverse().find((m) => m.role === "assistant" && m.content.includes("fixture-recovered"));
  record("context overflow recovery",
    s.status === "done" && Boolean(reply),
    `job=${s.status} recovered=${Boolean(reply)}`);
}

// 17r. arXiv search: fixture, normalized metadata, injection guard
{
  const g = await api("/api/bots", { method: "POST", body: JSON.stringify({ name: "Scholar", emoji: "🎓" }) });
  const s = await send(g.body.conversationId, "arxiv paper 논문 search 해줘");
  const msgs = await messagesOf(g.body.conversationId);
  const toolMsg = msgs.reverse().find((m) => m.role === "tool" && m.tool_name === "arxiv.search");
  const result = toolMsg ? JSON.parse(toolMsg.tool_result) : null;
  const paper = result?.papers?.[0];
  record("arXiv search (fixture + injection guard)",
    s.status === "done" && Boolean(paper?.title) && paper.authors?.length >= 2 && paper.url?.startsWith("https://arxiv.org/abs/")
    && Boolean(result?._contentBoundary),
    `papers=${result?.papers?.length ?? 0} first="${paper?.title?.slice(0, 50) ?? ""}" boundary=${Boolean(result?._contentBoundary)}`);
}

// 17s. PubMed search: two-step esearch+esummary fixture
{
  const g = await api("/api/bots", { method: "POST", body: JSON.stringify({ name: "BioScholar", emoji: "🧬" }) });
  const s = await send(g.body.conversationId, "pubmed medical search 해줘");
  const msgs = await messagesOf(g.body.conversationId);
  const toolMsg = msgs.reverse().find((m) => m.role === "tool" && m.tool_name === "pubmed.search");
  const result = toolMsg ? JSON.parse(toolMsg.tool_result) : null;
  const paper = result?.papers?.[0];
  record("PubMed search (fixture, 2-step esearch+esummary)",
    s.status === "done" && Boolean(paper?.title) && paper.url?.includes("pubmed.ncbi.nlm.nih.gov") && Boolean(paper.journal),
    `papers=${result?.papers?.length ?? 0} first="${paper?.title?.slice(0, 50) ?? ""}" journal="${paper?.journal ?? ""}"`);
}

// 17t. research.report: structured Markdown + knowledge indexing
{
  const g = await api("/api/bots", { method: "POST", body: JSON.stringify({ name: "Reporter", emoji: "📝" }) });
  const s = await send(g.body.conversationId, "research report 보고서");
  const msgs = await messagesOf(g.body.conversationId);
  const toolMsg = msgs.reverse().find((m) => m.role === "tool" && m.tool_name === "research.report");
  const result = toolMsg ? JSON.parse(toolMsg.tool_result) : null;
  const hasSections = result?.ok === true && result.sections === 7 && result.chunksIndexed > 0;
  const indexed = await api(`/api/knowledge?botId=${g.body.id}`);
  const hasKnowledge = (indexed.body?.documents ?? []).length > 0;
  record("research report (structured Markdown + FTS indexing)",
    s.status === "done" && hasSections && hasKnowledge,
    `file=${result?.filename ?? "none"} chunks=${result?.chunksIndexed ?? 0} knowledge=${hasKnowledge}`);
}

// 18. composio without key → clear error
{
  const r = await api("/api/tool-sources", { method: "POST", body: JSON.stringify({ name: "comp", kind: "composio" }) });
  record("composio unconfigured error", r.body.status === "error" && /API key/i.test(r.body.detail), `detail="${r.body.detail}"`);
}

// 19. audit trail incl. policy deny (SSRF guard)
{
  const s = await send(fixProviderBotConv, "ssrf 차단 테스트");
  const msgs = await messagesOf(fixProviderBotConv);
  const toolMsg = msgs.reverse().find((m) => m.role === "tool" && m.tool_name === "browser.fetch");
  const result = toolMsg ? JSON.parse(toolMsg.tool_result) : null;
  const audit = await api("/api/audit?limit=200");
  const denyRow = (audit.body as any[]).find((a) => a.decision === "deny" && a.tool === "browser.fetch");
  const allowRow = (audit.body as any[]).find((a) => a.decision === "allow" && a.detail === "executed");
  record("audit trail + SSRF policy deny", Boolean(denyRow) && Boolean(allowRow) && result?.error?.includes("private"), `deny="${denyRow?.detail?.slice(0, 60)}" allow rows=${(audit.body as any[]).filter((a) => a.decision === "allow").length}`);
}

// 20. skills library seeded
{
  const r = await api("/api/skills");
  record("skills library", (r.body as any[]).some((s) => s.name === "web-research"), `skills=${(r.body as any[]).map((s: any) => s.name).join(",")}`);
}

// 21. desktop screenshot (honest capture — may be permission-blocked)
{
  const s = await send(alphaConv, "화면 스크린샷 찍어줘");
  const msgs = await messagesOf(alphaConv);
  const toolMsg = msgs.reverse().find((m) => m.role === "tool" && m.tool_name === "desktop.screenshot");
  const result = toolMsg ? JSON.parse(toolMsg.tool_result) : null;
  const ok = Boolean(result?.mediaPath);
  const expectedError = process.platform === "darwin"
    ? /permission|screencapture/i.test(result?.error ?? "")
    : /implemented for macOS/i.test(result?.error ?? "");
  record("desktop screenshot (macOS)", Boolean(toolMsg) && (ok || expectedError), ok ? `media=${result.mediaPath} bytes=${result.bytes}` : `error="${result?.error?.slice(0, 80)}"`);
}

// 22. persistence across restart
{
  const before = await messagesOf(alphaConv);
  await stopServer();
  await startServer();
  const after = await messagesOf(alphaConv);
  const boot = await api("/api/bootstrap");
  record("persistence across restart", after.length === before.length && (boot.body.bots as any[]).length >= 4, `messages before=${before.length} after=${after.length} bots=${(boot.body.bots as any[]).length}`);
}

// 23. routine fires on schedule (created at 11.5, checked now)
{
  const fired = await waitFor(async () => {
    const w = await api("/api/bootstrap");
    const conv = (w.body.conversations as any[]).find((c: any) => c.kind === "dm" && c.bot_id === workerId);
    if (!conv) return false;
    const msgs = await messagesOf(conv.id);
    return msgs.some((m) => m.role === "user" && m.content.includes("[routine: 정시 인사]"));
  }, 90_000, "routine fire");
  const w2 = await api("/api/bootstrap");
  const conv = (w2.body.conversations as any[]).find((c: any) => c.kind === "dm" && c.bot_id === workerId);
  const msgs = conv ? await messagesOf(conv.id) : [];
  const routineReply = msgs.some((m) => m.role === "assistant");
  record("routine auto-fires (cron)", fired && routineReply, `routine msg seen=${fired} bot replied=${routineReply}`);
}

// 24. context compaction
{
  const big = "커피 좋아함 ".repeat(4200); // ~29k chars > 24k threshold
  await send(fixProviderBotConv, big);
  const s = await send(fixProviderBotConv, "이제 압축 테스트 두번째 메시지");
  const msgs = await messagesOf(fixProviderBotConv);
  const hasSummary = msgs.some((m) => m.role === "system");
  record("context compaction", s.status === "done" && hasSummary, `system summary row=${hasSummary} messages=${msgs.length}`);
}

// 25. browser.open graceful unavailability (playwright optional)
{
  const s = await send(fixProviderBotConv, "openpage 테스트");
  const msgs = await messagesOf(fixProviderBotConv);
  const toolMsg = msgs.reverse().find((m) => m.role === "tool" && m.tool_name === "browser.open");
  const result = toolMsg ? JSON.parse(toolMsg.tool_result) : null;
  record(
    "interactive browser tools (optional playwright)",
    Boolean(toolMsg) && (result?.screenshot ? result?.title?.includes("Example Domain") : result?.error?.includes("playwright")),
    result?.screenshot ? `screenshot=${result.screenshot} title="${result?.title}"` : `error="${result?.error?.slice(0, 90)}"`
  );
}

// 26. bot lifecycle: rename + delete cascade
{
  const b = await api("/api/bots", { method: "POST", body: JSON.stringify({ name: "TempBot", emoji: "🗑" }) });
  await send(b.body.conversationId, "임시 메시지");
  const patch = await api(`/api/bots/${b.body.id}`, { method: "PATCH", body: JSON.stringify({ name: "TempBot2", persona: "수정됨" }) });
  const renamed = (await api("/api/bootstrap")).body.bots.find((x: any) => x.id === b.body.id);
  const del = await api(`/api/bots/${b.body.id}`, { method: "DELETE" });
  const after = (await api("/api/bootstrap")).body.bots.find((x: any) => x.id === b.body.id);
  record("bot lifecycle (rename + delete cascade)", patch.status === 200 && renamed?.name === "TempBot2" && del.status === 200 && !after, `renamed=${renamed?.name} deleted=${!after}`);
}

// 30. access token auth: second server with OPENBOT_AUTH_TOKEN — api 401/200, ws rejected, health open
{
  const port = PORT + 1; // 메인 매트릭스 서버와 포트 충돌 금지 (랜덤 범위가 같으면 엉뚱한 서버가 응답함)
  const authData = fs.mkdtempSync(path.join(os.tmpdir(), "openbot-auth-"));
  const AUTH = "matrix-test-token-1234";
  const authServer = spawn(path.resolve(here, "../../node_modules/.bin/tsx"), [path.join(here, "..", "index.ts")], {
    cwd: here,
    env: { ...process.env, OPENBOT_PORT: String(port), OPENBOT_HOST: "127.0.0.1", OPENBOT_DATA_DIR: authData, OPENBOT_AUTH_TOKEN: AUTH },
    stdio: ["ignore", "ignore", "ignore"],
    detached: true,
  });
  const base2 = `http://127.0.0.1:${port}`;
  const up = await waitFor(async () => {
    try { return (await fetch(`${base2}/api/health`)).ok; } catch { return false; }
  }, 20_000, "auth server up");
  const healthOpen = (await (await fetch(`${base2}/api/health`)).json()) as { ok?: boolean };
  const noToken = await fetch(`${base2}/api/bootstrap`);
  const badToken = await fetch(`${base2}/api/bootstrap`, { headers: { authorization: "Bearer wrong" } });
  const goodToken = await fetch(`${base2}/api/bootstrap`, { headers: { authorization: `Bearer ${AUTH}` } });
  const qTokenBlocked = await fetch(`${base2}/api/bootstrap?token=${encodeURIComponent(AUTH)}`);
  const qTokenMedia = await fetch(`${base2}/api/media/nonexistent.png?token=${encodeURIComponent(AUTH)}`);
  // WS without token must be rejected (socket destroyed → connection error)
  let wsBlocked = false;
  try {
    const ws = new (await import("ws")).WebSocket(`ws://127.0.0.1:${port}/ws`);
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => { ws.terminate(); resolve(); }, 3000);
      ws.on("open", () => { clearTimeout(t); ws.terminate(); resolve(); });
      ws.on("error", () => { clearTimeout(t); reject(new Error("blocked")); });
    });
  } catch {
    wsBlocked = true;
  }
  record("access token auth (OPENBOT_AUTH_TOKEN)",
    up && healthOpen?.ok === true && noToken.status === 401 && badToken.status === 401 && goodToken.status === 200 && qTokenBlocked.status === 401 && qTokenMedia.status === 404 && wsBlocked,
    `health=${healthOpen?.ok} noToken=${noToken.status} bad=${badToken.status} good=${goodToken.status} qApi=${qTokenBlocked.status} qMedia=${qTokenMedia.status} wsBlocked=${wsBlocked}`);
  try { process.kill(-authServer.pid!, "SIGKILL"); } catch { /* already gone */ }
  await fsp.rm(authData, { recursive: true, force: true }).catch(() => undefined);
}

// 31. hybrid knowledge search: Korean synonym query hits via embedding where FTS misses (optional bge-m3)
{
  let hasEmbedModel = false;
  try {
    const tags = (await (await fetch("http://localhost:11434/api/tags", { signal: AbortSignal.timeout(3000) })).json()) as { models?: { name: string }[] };
    hasEmbedModel = (tags.models ?? []).some((m: { name: string }) => m.name.startsWith("bge-m3"));
  } catch { /* ollama absent */ }
  if (!hasEmbedModel) {
    record("hybrid knowledge search (optional bge-m3)", true, "skipped — bge-m3 not pulled, FTS-only fallback in effect");
  } else {
    const b = await api("/api/bots", { method: "POST", body: JSON.stringify({ name: "KnBot", emoji: "📚" }) });
    const botId = b.body.id as string;
    const kdir = path.join(dataDir, "knowledge", botId);
    fs.mkdirSync(kdir, { recursive: true });
    fs.writeFileSync(path.join(kdir, "recipe.md"),
      "우리 할머니의 김치찌개 레시피. 재료: 묵은지 한포기, 돼지고기 300g, 고춧가루 두스푼, 다진 마늘. 오래 끓일수록 국물이 진해지고 시원한 맛이 난다. 겨울철 몸을 데워주는 대표적인 한국의 매운 탕 요리다.", "utf8");
    const idx = await api("/api/knowledge/index", { method: "POST", body: JSON.stringify({ botId, path: "recipe.md" }) });
    // 임베딩은 백그라운드 — 유의어 쿼리로 폴링 (문서에 없는 표현 "매운 국물 요리")
    let hybridHit = false, tries = 0;
    for (; tries < 15 && !hybridHit; tries++) {
      await new Promise((r) => setTimeout(r, 2500));
      const s = await api(`/api/knowledge/search?botId=${botId}&q=${encodeURIComponent("매운 국물 요리")}`);
      hybridHit = (s.body.results ?? []).some((r: { content: string }) => r.content.includes("김치찌개"));
    }
    const direct = await api(`/api/knowledge/search?botId=${botId}&q=${encodeURIComponent("김치찌개")}`);
    record("hybrid knowledge search (optional bge-m3)",
      idx.status === 200 && idx.body.chunks === 1 && hybridHit && (direct.body.results ?? []).length > 0,
      `chunks=${idx.body.chunks} synonymHit=${hybridHit} (polls=${tries}) directHit=${(direct.body.results ?? []).length}`);
  }
}

// 32. skill proposals: 대화 증류 → 검토 → 승인 시 skills 라이브러리 반영 (자체호스팅 automatic learning)
{
  const b = await api("/api/bots", { method: "POST", body: JSON.stringify({ name: "LearnBot", emoji: "🎓", providerId: fixProviderId }) });
  const lConv = b.body.conversationId as string;
  await send(lConv, "skilldemo 로 주간 보고서 자동화해줘");
  await send(lConv, "skilldemo 방금 그 절차로 다시 해줘");
  const prop = await api("/api/skill-proposals", { method: "POST", body: JSON.stringify({ conversationId: lConv }) });
  const proposal = prop.body?.proposal as { id: string; name: string } | undefined;
  const listed = await api("/api/skill-proposals?status=pending");
  const inList = (listed.body as any[]).find((p) => p.id === proposal?.id);
  const ap = proposal ? await api(`/api/skill-proposals/${proposal.id}/approve`, { method: "POST" }) : { status: 0 };
  const seeded = proposal ? fs.existsSync(path.join(dataDir, "skills", proposal.name, "SKILL.md")) : false;
  const skillsApi = await api("/api/skills");
  const visible = (skillsApi.body as any[]).find((s) => s.name === proposal?.name);
  const after = await api("/api/skill-proposals?status=pending");
  record("skill proposals: distill → review → approve seeds library",
    prop.status === 200 && Boolean(proposal) && prop.body.proposal.name === "weekly-report-skill" && Boolean(inList) && ap.status === 200 && seeded && Boolean(visible) && (after.body as any[]).length === 0,
    `prop=${prop.status} name=${prop.body?.proposal?.name} approve=${ap.status} seeded=${seeded} botSees=${Boolean(visible)}`);
}

// 33. routine mode/goal: 보고만 모드와 목표(Until)가 저장된다
{
  const b = await api("/api/bots", { method: "POST", body: JSON.stringify({ name: "GoalBot", emoji: "🎯" }) });
  const r = await api("/api/routines", { method: "POST", body: JSON.stringify({
    botId: b.body.id, cron: "0 8 * * 1-5", prompt: "릴리스 노트 상황 확인", name: "릴리스 감시", mode: "report", goal: "릴리스 노트 초안 승인",
  }) });
  const boot2 = await api("/api/bootstrap");
  const row = (boot2.body.routines as any[]).find((x) => x.id === r.body.id);
  record("routine mode+goal stored (check-in / until)",
    r.status === 201 && row?.mode === "report" && row?.goal === "릴리스 노트 초안 승인",
    `create=${r.status} mode=${row?.mode} goal="${row?.goal}"`);
}

// 34. computer use: 브라우저 프로필 영속 + 제어권 이관 + 시크릿 직주입 + 라이브 프레임 (optional playwright)
{
  let hasPlaywright = true;
  try { await import("playwright"); } catch { hasPlaywright = false; }
  if (!hasPlaywright) {
    record("computer use: profile persistence + takeover + secret (optional playwright)", true, "skipped — playwright not installed");
  } else {
    const b = await api("/api/bots", { method: "POST", body: JSON.stringify({ name: "UseBot", emoji: "🖱", providerId: fixProviderId }) });
    if (!b.body?.id || !b.body?.conversationId) {
      record("computer use suite", false, `bot create failed: ${JSON.stringify(b.body).slice(0, 120)}`);
    } else {
    const uConv = b.body.conversationId as string;

    // 🅒 세션 영속: 열기 → 닫기 → 다시 열기 → localStorage 유지
    const s1 = await send(uConv, "profilepage 열어줘");
    if (s1.status !== "done") { /* fallthrough: 결과 검사에서 판정 */ }
    const open1 = [...(await messagesOf(uConv))].reverse().find((m) => m.role === "tool" && m.tool_name === "browser.open");
    const r1 = open1 ? JSON.parse(open1.tool_result ?? "{}") : {};
    if (!r1.text) record("computer use: first visit", false, `browser.open result=${JSON.stringify(r1).slice(0, 160)}`);
    const visit1 = String(r1.text ?? "");
    const sC = await send(uConv, "closepage 닫아줘");
    void sC.status;
    const s2 = await send(uConv, "profilepage 다시 열어줘");
    void s2.status;
    const open2 = [...(await messagesOf(uConv))].reverse().find((m) => m.role === "tool" && m.tool_name === "browser.open");
    const r2 = open2 ? JSON.parse(open2.tool_result ?? "{}") : {};
    const visit2 = String(r2.text ?? "");
    const persisted = visit1.includes("PROFILE:none") && visit2.includes("PROFILE:persisted-ok");
    record("computer use: 브라우저 프로필 영속(userDataDir)", persisted,
      `visit1="${visit1.slice(0, 24)}" visit2="${visit2.slice(0, 28)}"`);

    // 🅔 주소 가드: 브라우저가 가는 모든 주소. 측정 2026-12-04: 검사하는 것은 도구에 넘겨준 URL 하나뿐이라
    // 302와 browser.click 둘 다 루프백 페이지의 글자를 그대로 돌려줬다.
    const lastToolOf = async (name: string): Promise<Record<string, unknown>> => {
      const m = [...(await messagesOf(uConv))].reverse().find((x) => x.role === "tool" && x.tool_name === name);
      return m ? (JSON.parse(m.tool_result ?? "{}") as Record<string, unknown>) : {};
    };
    const leakedInside = (r: Record<string, unknown>): boolean => JSON.stringify(r).includes("INNER-SECRET-SENTINEL");
    const insideOpen = await send(uConv, "insidepage 열어줘");
    void insideOpen.status;
    const rInsideOpen = await lastToolOf("browser.open");
    record("computer use: browser.open follows no redirect to an address the guard refuses",
      !leakedInside(rInsideOpen) && typeof rInsideOpen.error === "string",
      `result=${JSON.stringify(rInsideOpen).slice(0, 150)}`);
    const backOpen = await send(uConv, "profilepage 열어줘");
    void backOpen.status;
    const rBackOpen = await lastToolOf("browser.open");
    record("computer use: an ordinary page still opens with every request held",
      String(rBackOpen.text ?? "").includes("PROFILE:persisted-ok"),
      `text="${String(rBackOpen.text ?? "").slice(0, 40)}"`);
    const insideClick = await send(uConv, "insideclick 눌러줘");
    void insideClick.status;
    const rInsideClick = await lastToolOf("browser.click");
    const insideSnap = await send(uConv, "insidesnap 보여줘");
    void insideSnap.status;
    const rInsideSnap = await lastToolOf("browser.snapshot");
    record("computer use: browser.click follows no link to an address the guard refuses, and nothing of it is read back after",
      !leakedInside(rInsideClick) && !leakedInside(rInsideSnap) && typeof rInsideClick.error === "string",
      `click=${JSON.stringify(rInsideClick).slice(0, 110)} snapshot=${JSON.stringify(rInsideSnap).slice(0, 90)}`);
    const restoreOpen = await send(uConv, "profilepage 열어줘");
    void restoreOpen.status;

    const computerId = (b.body as any).computerId ?? ((await api("/api/bootstrap")).body as any).bots.find((x: any) => x.id === (b.body as any).id)?.computer_id;

    // 🅑 제어권 이관: request_help → 승인 전 act 차단 → 승인 → act 허용 → 반납 → done_by_person
    autoApprove = false; // 승인 카드를 직접 제어 (자동 승인과 경합 방지)
    const pHelpRaw = await api(`/api/conversations/${uConv}/messages`, { method: "POST", body: JSON.stringify({ content: "requesthelp 실행해줘" }) });
    const pHelp = { jobId: (pHelpRaw.body as any).jobId };
    await waitFor(async () => {
      const a = await api("/api/approvals?status=pending");
      return Array.isArray(a.body) && a.body.some((x: any) => x.tool === "computer.request_help");
    }, 15_000, "help approval appears");
    const helpRow = ((await api("/api/approvals?status=pending")).body as any[]).find((x) => x.tool === "computer.request_help");
    const actBlocked = await api("/api/browser/act", { method: "POST", body: JSON.stringify({ computerId, botId: b.body.id, action: { kind: "click", x: 10, y: 10 } }) });
    const ap = await api(`/api/approvals/${helpRow.id}/approve`, { method: "POST" });
    // 승인 → 도구 재개 → takeover 등록 사이의 경쟁: act가 통과할 때까지 짧게 폴링
    let actOk = { status: 0 };
    for (let i = 0; i < 12; i++) {
      await new Promise((r) => setTimeout(r, 700));
      actOk = await api("/api/browser/act", { method: "POST", body: JSON.stringify({ computerId, botId: b.body.id, action: { kind: "click", x: 10, y: 10 } }) });
      if (actOk.status === 200) break;
    }
    const rel = await api("/api/browser/release", { method: "POST", body: JSON.stringify({ computerId, botId: b.body.id }) });
    const dHelp = await waitJobDone((pHelp as { jobId?: string }).jobId ?? "", 30_000);
    const helpTool = [...(await messagesOf(uConv))].reverse().find((m) => m.role === "tool" && m.tool_name === "computer.request_help");
    const helpRes = helpTool ? JSON.parse(helpTool.tool_result) : null;
    record("computer use: 제어권 이관(request_help→act→반납)",
      ap.status === 200 && actBlocked.status === 409 && actOk.status === 200 && rel.status === 200 && dHelp === "done" && helpRes?.done_by_person === true,
      `blocked=${actBlocked.status} act=${actOk.status} rel=${rel.status} job=${dHelp} byPerson=${helpRes?.done_by_person}`);

    // 🔑 시크릿 직주입: 응답·감사에 미노출
    autoApprove = false;
    const pSecRaw = await api(`/api/conversations/${uConv}/messages`, { method: "POST", body: JSON.stringify({ content: "requestsecret 실행해줘" }) });
    const pSec = { jobId: (pSecRaw.body as any).jobId };
    await waitFor(async () => {
      const a = await api("/api/approvals?status=pending");
      return Array.isArray(a.body) && a.body.some((x: any) => x.tool === "computer.request_secret");
    }, 15_000, "secret approval appears");
    const secRow = ((await api("/api/approvals?status=pending")).body as any[]).find((x) => x.tool === "computer.request_secret");
    const secRes = await api("/api/browser/secret", { method: "POST", body: JSON.stringify({ approvalId: secRow.id, secret: "sk-test-123" }) });
    const dSec = await waitJobDone((pSec as { jobId?: string }).jobId ?? "", 30_000);
    const secTool = [...(await messagesOf(uConv))].reverse().find((m) => m.role === "tool" && m.tool_name === "computer.request_secret");
    const secResult = secTool ? JSON.parse(secTool.tool_result) : null;
    const auditRows = await api("/api/audit?limit=30");
    const leaked = JSON.stringify(auditRows.body).includes("sk-test-123") || JSON.stringify(secResult).includes("sk-test-123");
    record("computer use: 시크릿 직주입(마스크, 봇 미노출)",
      secRes.status === 200 && dSec === "done" && secResult?.filled === true && !leaked,
      `secret=${secRes.status} job=${dSec} filled=${secResult?.filled} leaked=${leaked}`);

    autoApprove = true;
    // 🅐 라이브 프레임: watch → browser.frame 수신
    const WebSocket2 = (await import("ws")).default;
    let gotFrame = false;
    const wsClient = new WebSocket2(`ws://127.0.0.1:${PORT}/ws`);
    wsClient.on("open", () => wsClient.send(JSON.stringify({ type: "browser.watch", botId: b.body.id })));
    wsClient.on("message", (d: Buffer) => { if (String(d).includes("browser.frame") && String(d).includes("data:image/jpeg")) gotFrame = true; });
    await new Promise((r) => setTimeout(r, 3500));
    wsClient.close();
    record("computer use: 라이브 화면 스트리밍(WS jpeg)", gotFrame, `frames received=${gotFrame}`);

    // 🅔 ask_person + 🅗 routine.create + 트리거 + initiator 감사
    // the bell listens for notification.new — ask_person used to broadcast a name nothing listened to
    const wsAsk = new (await import("ws")).default(`ws://127.0.0.1:${PORT}/ws`);
    let askNotified = false;
    wsAsk.on("message", (d: Buffer) => { const m = JSON.parse(String(d)); if (m.type === "notification.new" && m.notification?.kind === "ask_person") askNotified = true; });
    await new Promise((r) => wsAsk.on("open", r));
    const pAsk = await api(`/api/conversations/${uConv}/messages`, { method: "POST", body: JSON.stringify({ content: "askperson 실행해줘" }) });
    await waitJobDone((pAsk.body as any).jobId, 30_000);
    const notifs = await api("/api/notifications");
    const askNotif = (notifs.body as any[]).find((n) => n.kind === "ask_person");
    const pRc = await api(`/api/conversations/${uConv}/messages`, { method: "POST", body: JSON.stringify({ content: "routinecreate 등록해줘" }) });
    await waitJobDone((pRc.body as any).jobId, 30_000);
    const rcTool = [...(await messagesOf(uConv))].reverse().find((m) => m.role === "tool" && m.tool_name === "routine.create");
    const rcRes = rcTool ? JSON.parse(rcTool.tool_result) : null;
    const trig = await api("/api/triggers/matrixtrig", { method: "POST" });
    let routineAudit: any = undefined;
    let debugRows: any[] = [];
    for (let i = 0; i < 12 && !routineAudit; i++) {
      await new Promise((r) => setTimeout(r, 1500));
      await approvePending(); // 트리거 잡의 browser.open이 ask 정책 — 승인해 줘야 실행된다
      const auditNobody = await api("/api/audit?nobody=1&limit=50");
      routineAudit = (auditNobody.body as any[]).find((a) => a.initiator === "routine" && a.bot_id === b.body.id);
      debugRows = auditNobody.body as any[];
    }
    record("능동 질문·루틴 쓰기·이벤트 트리거·initiator 감사",
      Boolean(askNotif) && askNotified && rcRes?.created === true && trig.status === 200 && (trig.body as any).fired >= 1 && Boolean(routineAudit),
      `askNotif=${Boolean(askNotif)} askBellEvent=${askNotified} routine=${rcRes?.created} fired=${(trig.body as any)?.fired} initiatorAudit=${Boolean(routineAudit)} nobodyRows=${debugRows.length} sample=${JSON.stringify(debugRows.slice(0, 2)).slice(0, 160)}`);
    wsAsk.close();
    }
  }
}

// 35. a template's policy belongs to that bot only
{
  const before = await api("/api/tool-policies/presets");
  const modeOf = async (tool: string): Promise<string | undefined> => ((await api("/api/tool-policies")).body as { tool: string; mode: string }[]).find((r) => r.tool === tool)?.mode;
  const terminalBefore = await modeOf("terminal.exec");
  const t = await api("/api/bot-templates/data-analyst/create", { method: "POST", body: JSON.stringify({}) });
  const wsBot = t.body.id as string;
  const wsConv = t.body.conversationId as string;
  // the template fires its first message — let it settle
  await waitFor(async () => !((await api("/api/queue")).body as any[]).some((j) => j.bot_id === wsBot && ["pending", "running"].includes(j.status)), 60_000, "template first message settles");
  const terminalAfter = await modeOf("terminal.exec");
  const currentAfter = (await api("/api/tool-policies/presets")).body.current;
  const presetOnBot = ((await api("/api/bootstrap")).body.bots as { id: string; policy_preset?: string | null }[]).find((b) => b.id === wsBot)?.policy_preset;

  autoApprove = false;
  // the workshop bot: a shell command runs with no approval card
  const r1 = await api(`/api/conversations/${wsConv}/messages`, { method: "POST", body: JSON.stringify({ content: "terminal 로 run 해줘" }) });
  const d1 = await waitJobDone(r1.body.jobId, 60_000);
  await new Promise((r) => setTimeout(r, 800));
  const wsTools = (await messagesOf(wsConv)).filter((m) => m.role === "tool" && m.tool_name === "terminal.exec");
  const wsRan = d1 === "done" && wsTools.length > 0 && JSON.parse(wsTools[wsTools.length - 1].tool_result ?? "{}").exitCode === 0;
  const wsAsked = ((await api("/api/approvals")).body as { conversation_id: string | null; tool: string }[]).some((a) => a.conversation_id === wsConv && a.tool === "terminal.exec");
  // any other bot: the very same request still asks
  const r2 = await api(`/api/conversations/${alphaConv}/messages`, { method: "POST", body: JSON.stringify({ content: "terminal 로 run 해줘" }) });
  const otherAsked = await waitFor(async () => ((await api("/api/approvals?status=pending")).body as any[]).some((a) => a.conversation_id === alphaConv && a.tool === "terminal.exec"), 15_000, "other bot still asks");
  for (const a of (await api("/api/approvals?status=pending")).body as { id: string }[]) await api(`/api/approvals/${a.id}/deny`, { method: "POST" });
  await waitJobDone(r2.body.jobId, 30_000);
  autoApprove = true;
  record("template policy is per-bot (one workshop bot does not loosen the others)",
    t.status === 201 && terminalBefore === terminalAfter && before.body.current === currentAfter && presetOnBot === "workshop" && wsRan && !wsAsked && otherAsked,
    `global terminal ${terminalBefore}→${terminalAfter} | global preset ${before.body.current}→${currentAfter} | botPreset=${presetOnBot} | workshop bot ran=${wsRan} asked=${wsAsked} | other bot asked=${otherAsked}`);
}

// 36. message feedback: one rating per message, and the message says which
{
  const target = (await messagesOf(alphaConv)).filter((m) => m.role === "assistant" && m.content).pop();
  const rate = (rating: string) => api("/api/feedback", { method: "POST", body: JSON.stringify({ messageId: target.id, conversationId: alphaConv, botId: alphaId, rating }) });
  const up = await rate("up");
  const down = await rate("down");
  const afterDown = (await messagesOf(alphaConv)).find((m) => m.id === target.id);
  const mine = ((await api("/api/feedback/stats")).body as { bot_id: string; thumbs_up: number; thumbs_down: number }[]).find((x) => x.bot_id === alphaId);
  const clear = await rate("down");
  const afterClear = (await messagesOf(alphaConv)).find((m) => m.id === target.id);
  record("message feedback: one rating per message, shown on the message",
    up.status === 200 && down.status === 200 && afterDown?.feedback === "down" && mine?.thumbs_up === 0 && mine?.thumbs_down === 1 && clear.body.removed === true && afterClear?.feedback === null,
    `after 👍→👎 message=${afterDown?.feedback} stats 👍${mine?.thumbs_up} 👎${mine?.thumbs_down} | same again → removed=${clear.body.removed} message=${afterClear?.feedback}`);
}

// 37. running a task records where the work happens (the board's "대화" button opens it)
{
  const t = await api("/api/tasks", { method: "POST", body: JSON.stringify({ title: "대화 연결 확인", assigneeBotId: alphaId }) });
  const run = await api(`/api/tasks/${t.body.id}/run`, { method: "POST" });
  await waitJobDone(run.body.jobId, 60_000);
  const row = ((await api("/api/tasks")).body as { id: string; conversation_id: string | null }[]).find((x) => x.id === t.body.id);
  record("task run links its conversation", run.status === 202 && row?.conversation_id === run.body.conversationId, `status=${run.status} linked=${row?.conversation_id === run.body.conversationId}`);
  await api(`/api/tasks/${t.body.id}`, { method: "DELETE" });
}

// 38. deleting a bot removes what only it could use and leaves no orphan rows
{
  const b = await api("/api/bots", { method: "POST", body: JSON.stringify({ name: "CleanBot", emoji: "🧹" }) });
  const cid = b.body.id as string;
  const cConv = b.body.conversationId as string;
  fs.mkdirSync(path.join(dataDir, "knowledge", cid), { recursive: true });
  fs.writeFileSync(path.join(dataDir, "knowledge", cid, "notes.md"), "정리 검사용 문서입니다. ".repeat(40), "utf8");
  const idx = await api("/api/knowledge/index", { method: "POST", body: JSON.stringify({ botId: cid, path: "notes.md" }) });
  await send(cConv, "안녕");
  const assistant = (await messagesOf(cConv)).filter((m) => m.role === "assistant" && m.content).pop();
  await api("/api/feedback", { method: "POST", body: JSON.stringify({ messageId: assistant.id, conversationId: cConv, botId: cid, rating: "up" }) });
  const del = await api(`/api/bots/${cid}`, { method: "DELETE" });
  await new Promise((r) => setTimeout(r, 1500));
  const { DatabaseSync } = await import("node:sqlite");
  const d = new DatabaseSync(path.join(dataDir, "openbot.db"), { readOnly: true });
  const count = (sql: string): number => (d.prepare(sql).get(cid) as { n: number }).n;
  const orphans = (d.prepare("SELECT COUNT(*) AS n FROM messages m WHERE NOT EXISTS (SELECT 1 FROM conversations c WHERE c.id = m.conversation_id)").get() as { n: number }).n;
  const fts = count("SELECT COUNT(*) AS n FROM knowledge_fts WHERE bot_id=?");
  const fb = count("SELECT COUNT(*) AS n FROM message_feedback WHERE bot_id=?");
  const bots = count("SELECT COUNT(*) AS n FROM bots WHERE id=?");
  d.close();
  record("bot delete cleans up (indexes, feedback, no orphan messages)",
    Number(idx.body.chunks) >= 1 && del.status === 200 && orphans === 0 && fts === 0 && fb === 0 && bots === 0,
    `indexed=${idx.body.chunks} delete=${del.status} orphanMessages=${orphans} knowledgeRows=${fts} feedbackRows=${fb} botRows=${bots}`);
}

// 39. an image must not break a conversation with a model that has no vision
{
  const pngB64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
  const form = new FormData();
  form.append("file", new File([Uint8Array.from(atob(pngB64), (ch) => ch.charCodeAt(0))], "dot.png", { type: "image/png" }));
  const up = await fetch(`${BASE}/api/media/attachments`, { method: "POST", body: form });
  const att = (await up.json()) as { path: string; name: string; contentType: string };
  const withImage = (conv: string) => api(`/api/conversations/${conv}/messages`, {
    method: "POST", body: JSON.stringify({ content: "이 이미지가 뭐야?", attachments: [{ path: att.path, name: "dot.png", contentType: "image/png" }] }),
  });

  // first time this model is asked for an image: it is refused, answered again from text only, remembered
  const p = await api("/api/providers", { method: "POST", body: JSON.stringify({ name: "fixture-novision", kind: "openai-compatible", baseUrl: `http://127.0.0.1:${fixture.port}/v1`, apiKey: "fixture-key", model: "fixture-novision" }) });
  const b = await api("/api/bots", { method: "POST", body: JSON.stringify({ name: "NoVisionBot", emoji: "🙈", providerId: p.body.id }) });
  const refusedBefore = fixture.calls.imageRefused;
  const first = await withImage(b.body.conversationId);
  const d1 = await waitJobDone(first.body.jobId, 60_000);
  const petsBefore = fixture.calls.pets;
  // the image is still in the history: without the fix every later request in this conversation
  // failed with the same 400 (measured with qwen2.5:14b)
  const next = await api(`/api/conversations/${b.body.conversationId}/messages`, { method: "POST", body: JSON.stringify({ content: "pets 목록 보여줘" }) });
  const d2 = await waitJobDone(next.body.jobId, 60_000);
  const replies = (await messagesOf(b.body.conversationId)).filter((m) => m.role === "assistant" && m.content);
  const laterRequests = fixture.calls.chat.slice(-3).every((c) => !(c.body as { messages: { content: unknown }[] }).messages.some((m) => Array.isArray(m.content) && m.content.some((part) => (part as { type?: string })?.type === "image_url")));

  // already remembered: a second image to the same model is never sent to it
  const again = await withImage(b.body.conversationId);
  const d3 = await waitJobDone(again.body.jobId, 60_000);
  const refusedAfter = fixture.calls.imageRefused;

  record("image to a model without vision does not break the conversation",
    up.status === 201 && d1 === "done" && d2 === "done" && d3 === "done" && replies.length >= 2 && fixture.calls.pets > petsBefore && laterRequests && refusedAfter === refusedBefore + 1,
    `imageTurn=${d1} nextTurn=${d2} secondImage=${d3} toolStillWorks=${fixture.calls.pets > petsBefore} refused=${refusedBefore}→${refusedAfter} (once, then never sent) replies=${replies.length}`);
}

// ---------------------------------------------------------------- tool policy, second review
// Measured before these checks existed: on an instance whose operator had chosen 잠금, one missing
// policy row turned the preset into "custom", which let a workshop bot run terminal.exec unasked;
// and a default-policy bot could delegate to a workshop bot, whose run then executed unasked.

type PendingApproval = { id: string; bot_id: string; conversation_id: string; tool: string; status: string };
const pendingFor = async (botId: string, tool = "terminal.exec"): Promise<PendingApproval | undefined> =>
  ((await api("/api/approvals?status=pending")).body as PendingApproval[]).find((a) => a.bot_id === botId && a.tool === tool);
const terminalExecuted = async (botId: string): Promise<boolean> =>
  ((await api(`/api/audit?botId=${botId}`)).body as { tool: string; detail: string }[]).some((a) => a.tool === "terminal.exec" && a.detail === "executed");
const denyAllPending = async (): Promise<void> => {
  for (const a of (await api("/api/approvals?status=pending")).body as { id: string }[]) await api(`/api/approvals/${a.id}/deny`, { method: "POST" });
};
const newBot = (name: string, emoji: string) => api("/api/bots", { method: "POST", body: JSON.stringify({ name, emoji }) });
const say = (convId: string, content: string) => api(`/api/conversations/${convId}/messages`, { method: "POST", body: JSON.stringify({ content }) });
const setPreset = (botId: string, policyPreset: string) => api(`/api/bots/${botId}`, { method: "PATCH", body: JSON.stringify({ policyPreset }) });

// 40. 잠금 stays the strictest when a policy row is missing
{
  await api("/api/tool-policies/presets/locked/apply", { method: "POST" });
  const bot = await newBot("LockBot", "🔒");
  await setPreset(bot.body.id, "workshop");
  // a tool row that did not exist when the instance was created: what an upgrade leaves for the boot seed
  const { DatabaseSync } = await import("node:sqlite");
  const rw = new DatabaseSync(path.join(dataDir, "openbot.db"));
  rw.prepare("DELETE FROM tool_policies WHERE tool='knowledge.list'").run();
  rw.close();
  const readsLocked = (await api("/api/tool-policies/presets")).body.current === "locked";
  autoApprove = false;
  const r = await say(bot.body.conversationId, "terminal 로 run 해줘");
  const asked = await waitFor(async () => Boolean(await pendingFor(bot.body.id)), 15_000, "a locked instance asks the workshop bot");
  const ranUnasked = await terminalExecuted(bot.body.id);
  await denyAllPending();
  await waitJobDone(r.body.jobId, 30_000);
  autoApprove = true;
  // the boot seed fills the missing row with the operator's value, not with the seed list's default
  await stopServer();
  await startServer();
  const row = ((await api("/api/tool-policies")).body as { tool: string; mode: string }[]).find((p) => p.tool === "knowledge.list");
  const stillLocked = (await api("/api/tool-policies/presets")).body.current === "locked";
  await api("/api/tool-policies/presets/safe/apply", { method: "POST" });
  await api(`/api/bots/${bot.body.id}`, { method: "DELETE" });
  record("잠금 stays the strictest when a policy row is missing",
    readsLocked && asked && !ranUnasked && row?.mode === "ask" && stillLocked,
    `preset with a row missing=${readsLocked ? "locked" : "not locked"} | workshop bot asked=${asked} ran unasked=${ranUnasked} | after restart: row=${row?.mode ?? "absent"}, preset=${stillLocked ? "locked" : "other"}`);
}

// 41. a delegated run holds the strictest policy of its chain
{
  const a = await newBot("ChainAlpha", "🔵");
  const b = await newBot("ChainBeta", "🟠");
  await setPreset(b.body.id, "workshop");
  autoApprove = false;
  const r = await say(a.body.conversationId, "ChainBeta 에게 위임해줘: terminal 실행");
  const ownAsked = await waitFor(async () => Boolean(await pendingFor(a.body.id)), 15_000, "the bot the user addressed asks");
  const own = await pendingFor(a.body.id);
  if (own) await api(`/api/approvals/${own.id}/approve`, { method: "POST" });
  const peerAsked = await waitFor(async () => Boolean(await pendingFor(b.body.id)), 15_000, "the delegated run asks");
  const ranBeforeDecision = await terminalExecuted(b.body.id);
  const peer = await pendingFor(b.body.id);
  if (peer) await api(`/api/approvals/${peer.id}/approve`, { method: "POST" });
  const outcome = await waitJobDone(r.body.jobId, 30_000);
  autoApprove = true;
  const executed = await terminalExecuted(b.body.id);
  await api(`/api/bots/${a.body.id}`, { method: "DELETE" });
  await api(`/api/bots/${b.body.id}`, { method: "DELETE" });
  record("a delegated run holds the strictest policy of its chain (strict bot → workshop bot)",
    ownAsked && peerAsked && !ranBeforeDecision && outcome === "done" && executed,
    `addressed bot asked=${ownAsked} | delegated run asked=${peerAsked} ran before decision=${ranBeforeDecision} | job=${outcome} ran after approval=${executed}`);
}

// 42. the chain rule does not stop two workshop bots from working together
{
  const a = await newBot("ChainGamma", "🟢");
  const b = await newBot("ChainDelta", "🟡");
  await setPreset(a.body.id, "workshop");
  await setPreset(b.body.id, "workshop");
  const r = await send(a.body.conversationId, "ChainDelta 에게 위임해줘: terminal 실행");
  const approvals = ((await api("/api/approvals")).body as PendingApproval[]).filter((x) => [a.body.id, b.body.id].includes(x.bot_id) && x.tool === "terminal.exec");
  const deltaRan = await terminalExecuted(b.body.id);
  await api(`/api/bots/${a.body.id}`, { method: "DELETE" });
  await api(`/api/bots/${b.body.id}`, { method: "DELETE" });
  record("two workshop bots delegate without asking",
    r.status === "done" && approvals.length === 0 && deltaRan,
    `job=${r.status} approvals=${approvals.length} delegated bot ran=${deltaRan}`);
}

// 43. a saved "always" allowance belongs to the bot the user talks to, not to whoever delegates to it
// research.report asks under every preset, so the workshop bot asks for it directly too — which is
// what lets the user save "always" for it before a delegation tries to use that allowance.
{
  const tool = "research.report";
  const a = await newBot("ChainEpsilon", "🟣");
  const b = await newBot("ChainZeta", "🔴");
  await setPreset(b.body.id, "workshop");
  const approvalsFor = async (botId: string): Promise<number> =>
    ((await api("/api/approvals")).body as PendingApproval[]).filter((x) => x.bot_id === botId && x.tool === tool).length;
  autoApprove = false;
  const first = await say(b.body.conversationId, "보고서 작성해줘");
  const firstAsked = await waitFor(async () => Boolean(await pendingFor(b.body.id, tool)), 15_000, "the direct run asks");
  const row = await pendingFor(b.body.id, tool);
  if (row) await api(`/api/approvals/${row.id}/approve`, { method: "POST", body: JSON.stringify({ scope: "always" }) });
  await waitJobDone(first.body.jobId, 30_000);
  const saved = ((await api("/api/approval-allows")).body as { bot_id: string; tool: string }[]).some((x) => x.bot_id === b.body.id && x.tool === tool);
  // directly: the saved allowance applies
  const before = await approvalsFor(b.body.id);
  const direct = await say(b.body.conversationId, "보고서 다시 작성해줘");
  await waitJobDone(direct.body.jobId, 30_000);
  const directAsked = (await approvalsFor(b.body.id)) - before;
  // through a delegation from a default-policy bot: it does not
  const via = await say(a.body.conversationId, `ChainZeta 에게 위임해줘: 보고서 작성`);
  await waitFor(async () => Boolean(await pendingFor(a.body.id, tool)), 15_000, "addressed bot asks");
  const own = await pendingFor(a.body.id, tool);
  if (own) await api(`/api/approvals/${own.id}/approve`, { method: "POST" });
  const viaAsked = await waitFor(async () => Boolean(await pendingFor(b.body.id, tool)), 15_000, "delegated run asks despite the allowance");
  await denyAllPending();
  await waitJobDone(via.body.jobId, 30_000);
  autoApprove = true;
  await api(`/api/bots/${a.body.id}`, { method: "DELETE" });
  await api(`/api/bots/${b.body.id}`, { method: "DELETE" });
  record("a saved 'always' allowance does not follow a delegation",
    firstAsked && saved && directAsked === 0 && viaAsked,
    `first direct run asked=${firstAsked} allowance saved=${saved} | next direct run asked ${directAsked}× | delegated run asked=${viaAsked}`);
}
// 44. PATCH /bots/:id applies the rules POST does
{
  const b = await newBot("PatchBot", "🧪");
  const patch = (body: Record<string, unknown>) => api(`/api/bots/${b.body.id}`, { method: "PATCH", body: JSON.stringify(body) });
  const modal = await patch({ name: "바뀐 이름", emoji: "🧪", persona: "p", providerId: null, computerId: null, ttsProvider: "browser", policyPreset: null });
  const rejected = [
    await patch({ name: "" }),
    await patch({ status: "sleeping" }),
    await patch({ ttsProvider: "nope" }),
    await patch({ policyPreset: "yolo" }),
  ];
  const row = ((await api("/api/bootstrap")).body as { bots: { id: string; name: string; status: string }[] }).bots.find((x) => x.id === b.body.id);
  await api(`/api/bots/${b.body.id}`, { method: "DELETE" });
  record("PATCH /bots/:id applies the rules POST does (null model allowed; empty name, unknown status/preset rejected)",
    modal.status === 200 && rejected.every((r) => r.status === 400) && row?.name === "바뀐 이름" && row?.status === "active",
    `edit-modal body=${modal.status} | rejected=${rejected.map((r) => r.status).join(",")} | stored name="${row?.name}" status=${row?.status}`);
}

// 45. a duplicate keeps the bot's model and computer
{
  const p = await api("/api/providers", { method: "POST", body: JSON.stringify({ name: "fixture-dup", kind: "openai-compatible", baseUrl: `http://127.0.0.1:${fixture.port}/v1`, apiKey: "fixture-key", model: "fixture-dup" }) });
  const src = await api("/api/bots", { method: "POST", body: JSON.stringify({ name: "DupSrc", emoji: "📋", providerId: p.body.id }) });
  await api(`/api/bots/${src.body.id}`, { method: "PATCH", body: JSON.stringify({ computerId: teamComputerId }) });
  const dup = await api(`/api/bots/${src.body.id}/duplicate`, { method: "POST" });
  const copy = ((await api("/api/bootstrap")).body as { bots: { id: string; provider_id: string | null; computer_id: string | null }[] }).bots.find((x) => x.id === dup.body.id);
  await api(`/api/bots/${dup.body.id}`, { method: "DELETE" });
  await api(`/api/bots/${src.body.id}`, { method: "DELETE" });
  await api(`/api/providers/${p.body.id}`, { method: "DELETE" });
  record("a duplicate keeps the bot's model and computer",
    dup.status === 201 && copy?.provider_id === p.body.id && copy?.computer_id === teamComputerId,
    `duplicate=${dup.status} model kept=${copy?.provider_id === p.body.id} computer kept=${copy?.computer_id === teamComputerId}`);
}

// 46. a data file goes into the workspace over HTTP — the data analyst's files had to be placed by hand
{
  const put = async (name: string, content: string, extra: Record<string, string> = {}) => {
    const form = new FormData();
    form.append("file", new Blob([content]), name);
    form.append("scope", "workspace");
    for (const [k, v] of Object.entries(extra)) form.append(k, v);
    const res = await fetch(`${BASE}/api/files/upload`, { method: "POST", body: form });
    return { status: res.status, body: await res.json().catch(() => ({})) as { ok?: boolean; exists?: boolean; path?: string } };
  };
  const csv = "month,revenue\nJan,120\n";
  const first = await put("matrix-sales.csv", csv);
  const listed = ((await api("/api/files?scope=workspace")).body as { entries: { name: string }[] }).entries.some((e) => e.name === "matrix-sales.csv");
  const content = (await api("/api/files/content?scope=workspace&path=matrix-sales.csv")).body.content as string;
  const again = await put("matrix-sales.csv", csv);
  const replaced = await put("matrix-sales.csv", `${csv}Feb,135\n`, { overwrite: "true" });
  const after = (await api("/api/files/content?scope=workspace&path=matrix-sales.csv")).body.content as string;
  const traversal = await put("../../escape.csv", "x");
  const hidden = await put(".openbot_runner.py", "x");
  const big = new FormData();
  big.append("file", new Blob([new Uint8Array(26 * 1024 * 1024)]), "big.bin");
  big.append("scope", "workspace");
  const oversize = await fetch(`${BASE}/api/files/upload`, { method: "POST", body: big });
  record("a data file goes into the workspace over HTTP, and nothing else does",
    first.status === 201 && listed && content === csv && again.status === 409 && again.body.exists === true && replaced.status === 201 && after === `${csv}Feb,135\n`
      && traversal.body.path === "escape.csv" && hidden.status === 400 && oversize.status === 413,
    `upload=${first.status} listed=${listed} same name again=${again.status} overwrite=${replaced.status} "../../x" stored as="${traversal.body.path}" hidden name=${hidden.status} 26MB=${oversize.status}`);
}

// 47. the monthly cap counts every model call of a run — only the last one used to be written down
{
  const p = await api("/api/providers", { method: "POST", body: JSON.stringify({ name: "fixture-cap", kind: "openai-compatible", baseUrl: `http://127.0.0.1:${fixture.port}/v1`, apiKey: "fixture-key", model: "fixture-cap" }) });
  const b = await api("/api/bots", { method: "POST", body: JSON.stringify({ name: "CapBot", emoji: "📈", providerId: p.body.id }) });
  type CapRow = { bot_id: string; used_30d: number; monthly_token_cap: number | null; enabled: number };
  const caps = async () => ((await api("/api/usage-caps")).body as CapRow[]).find((r) => r.bot_id === b.body.id);
  const turn = async (content: string) => {
    const r = await api(`/api/conversations/${b.body.conversationId}/messages`, { method: "POST", body: JSON.stringify({ content }) });
    const outcome = await waitJobDone(r.body.jobId, 60_000);
    const job = ((await api("/api/queue")).body as { id: string; result?: string }[]).find((j) => j.id === r.body.jobId);
    return { outcome, result: job?.result ?? "" };
  };
  // the fixture answers 15 tokens per call; a tool call and the answer are two calls
  const first = await turn("pets 목록 보여줘");
  const usedAfterOneTurn = (await caps())?.used_30d;
  const invalid = await api(`/api/usage-caps/${b.body.id}`, { method: "PUT", body: JSON.stringify({ monthlyTokenCap: -5, enabled: true }) });
  await api(`/api/usage-caps/${b.body.id}`, { method: "PUT", body: JSON.stringify({ monthlyTokenCap: 20, enabled: true }) });
  const blocked = await turn("pets 다시 보여줘");
  await api(`/api/usage-caps/${b.body.id}`, { method: "PUT", body: JSON.stringify({ monthlyTokenCap: 100_000, enabled: true }) });
  const allowed = await turn("pets 한 번 더 보여줘");
  const end = await caps();
  await api(`/api/bots/${b.body.id}`, { method: "DELETE" });
  await api(`/api/providers/${p.body.id}`, { method: "DELETE" });
  record("the monthly token cap counts every model call of a run, and stops a bot that is over it",
    first.outcome === "done" && usedAfterOneTurn === 30 && invalid.status === 400 && blocked.outcome === "error" && /spend cap exceeded: monthly 30 \/ 20 tokens/.test(blocked.result) && allowed.outcome === "done" && end?.used_30d === 60,
    `one turn (tool call + answer)=${usedAfterOneTurn} tokens (was 15 when only the last call counted) | negative cap=${invalid.status} | over a cap of 20 → ${blocked.outcome}: "${blocked.result.slice(0, 44)}" | under a cap of 100000 → ${allowed.outcome}, total ${end?.used_30d}`);
}

// 48. a channel can be renamed, told who answers, and removed; a direct conversation can be emptied
{
  const a = await newBot("ConvAlpha", "🅰️");
  const b = await newBot("ConvBravo", "🅱️");
  const ch = await api("/api/conversations", { method: "POST", body: JSON.stringify({ kind: "channel", title: "오피스", botIds: [a.body.id, b.body.id] }) });
  const id = ch.body.id as string;
  const badMode = await api(`/api/conversations/${id}`, { method: "PATCH", body: JSON.stringify({ responderMode: "everyone" }) });
  const longTitle = await api(`/api/conversations/${id}`, { method: "PATCH", body: JSON.stringify({ title: "x".repeat(81) }) });
  await api(`/api/conversations/${id}`, { method: "PATCH", body: JSON.stringify({ title: "배포팀", responderMode: "lead", instructions: "짧게" }) });
  type Boot = { conversations: { id: string; title: string | null; responder_mode: string; instructions: string | null }[]; channelMembers: { conversation_id: string }[] };
  const stored = ((await api("/api/bootstrap")).body as Boot).conversations.find((c) => c.id === id);
  // "the first bot only": one message, one bot's answer (every member answers under the default)
  const said = await api(`/api/conversations/${id}/messages`, { method: "POST", body: JSON.stringify({ content: "기억해: 채널 검사" }) });
  await waitJobDone(said.body.jobId, 60_000);
  const answers = (await messagesOf(id)).filter((m) => m.role === "assistant" && m.content).length;
  await api(`/api/conversations/${id}`, { method: "DELETE" });
  const after = (await api("/api/bootstrap")).body as Boot;
  const toRemoved = await api(`/api/conversations/${id}/messages`, { method: "POST", body: JSON.stringify({ content: "누구 없어요?" }) });
  // a direct conversation is the bot's place in the list: it stays, and loses what was said
  const dm = await api(`/api/conversations/${a.body.conversationId}/messages`, { method: "POST", body: JSON.stringify({ content: "기억해: 지우기 전" }) });
  await waitJobDone(dm.body.jobId, 60_000);
  const beforeWipe = (await messagesOf(a.body.conversationId)).length;
  const wiped = await api(`/api/conversations/${a.body.conversationId}`, { method: "DELETE" });
  const afterWipe = (await messagesOf(a.body.conversationId)).length;
  const stillListed = after.conversations.some((c) => c.id === a.body.conversationId);
  await api(`/api/bots/${a.body.id}`, { method: "DELETE" });
  await api(`/api/bots/${b.body.id}`, { method: "DELETE" });
  record("a channel can be renamed, told who answers, and removed; a direct conversation can be emptied and keeps its place",
    ch.status === 201 && badMode.status === 400 && longTitle.status === 400 && stored?.title === "배포팀" && stored?.responder_mode === "lead" && stored?.instructions === "짧게"
      && answers === 1 && !after.conversations.some((c) => c.id === id) && !after.channelMembers.some((m) => m.conversation_id === id) && toRemoved.status === 404
      && wiped.status === 200 && beforeWipe > 0 && afterWipe === 0 && stillListed,
    `unknown mode=${badMode.status} 81-char name=${longTitle.status} | stored ${stored?.title}/${stored?.responder_mode}/${stored?.instructions} | answers under "first bot only"=${answers} | channel gone=${!after.conversations.some((c) => c.id === id)}, members gone=${!after.channelMembers.some((m) => m.conversation_id === id)}, writing to it=${toRemoved.status} | direct conversation messages ${beforeWipe}→${afterWipe}, still listed=${stillListed}`);
}

// 49. a tool set by hand outranks every preset, and does not turn a locked instance into "custom"
{
  const put = (tool: string, mode: string | null) => api(`/api/tool-policies/${tool}`, { method: "PUT", body: JSON.stringify({ mode }) });
  const overrides = async () => (await api("/api/tool-policies/presets")).body as { current: string; overrides: { tool: string; mode: string }[] };
  await api("/api/tool-policies/presets/safe/apply", { method: "POST" });
  const ws = await newBot("HandWs", "🔨");
  const plain = await newBot("HandPlain", "✋");
  await setPreset(ws.body.id, "workshop");
  const badMode = await put("terminal.exec", "always");
  const unknownTool = await put("no.such_tool", "ask");
  // tightened: the workshop bot, which runs the terminal unasked, asks now
  const tightened = await put("terminal.exec", "ask");
  autoApprove = false;
  const t = await say(ws.body.conversationId, "terminal 로 run 해줘");
  const asksNow = await waitFor(async () => Boolean(await pendingFor(ws.body.id)), 15_000, "the workshop bot asks for the terminal");
  await denyAllPending();
  await waitJobDone(t.body.jobId, 30_000);
  // loosened: a bot on the default policy runs python without asking
  const loosened = await put("python.exec", "allow");
  const p = await say(plain.body.conversationId, "pycode 로 계산해줘");
  const pyOutcome = await waitJobDone(p.body.jobId, 60_000);
  const pyAsked = Boolean(await pendingFor(plain.body.id, "python.exec"));
  await denyAllPending();
  // a locked instance with one tool loosened by hand is still locked, and still outranks a bot's own preset
  await api("/api/tool-policies/presets/locked/apply", { method: "POST" });
  await setPreset(ws.body.id, "workshop");
  await put("knowledge.search", "allow");
  const lockedState = await overrides();
  const l = await say(ws.body.conversationId, "terminal 로 run 해줘");
  const stillAsksUnderLocked = await waitFor(async () => Boolean(await pendingFor(ws.body.id)), 15_000, "잠금 outranks the bot's preset");
  await denyAllPending();
  await waitJobDone(l.body.jobId, 30_000);
  // taken back: the tool follows the preset again
  const back = await put("knowledge.search", null);
  // applying a preset clears what was set by hand, along with the per-bot ones
  await put("terminal.exec", "allow");
  await api("/api/tool-policies/presets/safe/apply", { method: "POST" });
  const afterPreset = await overrides();
  const terminalRow = ((await api("/api/tool-policies")).body as { tool: string; mode: string; explicit: number }[]).find((r) => r.tool === "terminal.exec");
  autoApprove = true;
  await api(`/api/bots/${ws.body.id}`, { method: "DELETE" });
  await api(`/api/bots/${plain.body.id}`, { method: "DELETE" });
  record("a tool set by hand outranks every preset, and does not turn a locked instance into \"custom\"",
    badMode.status === 400 && unknownTool.status === 404 && tightened.status === 200 && asksNow
      && loosened.status === 200 && pyOutcome === "done" && !pyAsked
      && lockedState.current === "locked" && lockedState.overrides.length === 1 && stillAsksUnderLocked
      && back.body.explicit === 0 && back.body.mode === "ask" && afterPreset.current === "safe" && afterPreset.overrides.length === 0 && terminalRow?.mode === "ask" && terminalRow.explicit === 0,
    `bad mode=${badMode.status} unknown tool=${unknownTool.status} | terminal set to ask → the workshop bot asks=${asksNow} | python set to allow → a default bot runs it unasked=${pyOutcome === "done" && !pyAsked} | locked with one tool changed: reads ${lockedState.current}, ${lockedState.overrides.length} override, the workshop bot still asks=${stillAsksUnderLocked} | taken back → ${back.body.mode}, explicit=${back.body.explicit} | after applying a preset: ${afterPreset.current}, ${afterPreset.overrides.length} overrides, terminal=${terminalRow?.mode}/${terminalRow?.explicit}`);
}

// 50. a team exported and imported again comes back the same
{
  const persona = "첫 줄\n\n둘째 줄: \"따옴표\", # 기호, 그리고 셋째 줄";
  const b = await api("/api/bots", { method: "POST", body: JSON.stringify({ name: "왕복봇", emoji: "🛡", persona }) });
  const ch = await api("/api/conversations", { method: "POST", body: JSON.stringify({ kind: "channel", title: "왕복 채널", botIds: [b.body.id] }) });
  await api(`/api/conversations/${ch.body.id}`, { method: "PATCH", body: JSON.stringify({ responderMode: "lead", instructions: "짧게 답할 것" }) });
  const rt = await api("/api/routines", { method: "POST", body: JSON.stringify({ botId: b.body.id, name: "왕복 루틴", cron: "0 9 * * *", prompt: "여러 줄\n프롬프트", mode: "report", goal: "보고가 끝나면 그만" }) });
  const exported = await fetch(`${BASE}/api/teams/export`);
  const text = await exported.text();
  type Imported = { name: string; emoji: string; persona: string } ;
  const dry = await api("/api/teams/import", { method: "POST", body: JSON.stringify({ markdown: text, dryRun: true }) });
  type Preview = { preview: { name: string; bots: Imported[]; channels: { title: string; instructions: string; responderMode: string; members: string[] }[]; routines: { name: string; cron: string; prompt: string; mode: string; goal: string; botName: string }[] } };
  const preview = (dry.body as Preview).preview;
  const shown = preview.bots.find((x) => x.name === "왕복봇");
  const shownChannel = preview.channels.find((x) => x.title === "왕복 채널");
  const shownRoutine = preview.routines.find((x) => x.name === "왕복 루틴");
  const botsBefore = ((await api("/api/bootstrap")).body as { bots: unknown[] }).bots.length;
  const imported = await api("/api/teams/import", { method: "POST", body: JSON.stringify({ markdown: text, dryRun: false }) });
  const after = (await api("/api/bootstrap")).body as { bots: { name: string; emoji: string; persona: string; policy_preset: string | null }[]; conversations: { kind: string; title: string | null; responder_mode?: string; instructions?: string | null }[]; routines: { name: string; mode: string; goal: string | null; prompt: string }[] };
  // counted, not "found": the first version of this check matched the original and passed while
  // the copy's name came back with the export's ⏰ marker still on it
  const copies = after.bots.filter((x) => x.name === "왕복봇");
  const copyChannels = after.conversations.filter((x) => x.kind === "channel" && x.title === "왕복 채널");
  const copyRoutines = after.routines.filter((x) => x.name === "왕복 루틴");
  const marked = after.routines.filter((x) => x.name.startsWith("⏰")).length;
  const [copy] = copies.slice(-1);
  const [copyChannel] = copyChannels.slice(-1);
  const [copyRoutine] = copyRoutines.slice(-1);
  const same =
    shown?.emoji === "🛡" && shown?.name === "왕복봇" && shown?.persona === persona
    && shownChannel?.responderMode === "lead" && shownChannel?.instructions === "짧게 답할 것" && shownChannel?.members[0] === "왕복봇"
    && shownRoutine?.mode === "report" && shownRoutine?.goal === "보고가 끝나면 그만" && shownRoutine?.prompt === "여러 줄\n프롬프트"
    && imported.status === 201 && copies.length === 2 && copyChannels.length === 2 && copyRoutines.length === 2 && marked === 0
    && copy?.emoji === "🛡" && copy?.persona === persona && (copy?.policy_preset ?? null) === null
    && copyChannel?.responder_mode === "lead" && copyChannel?.instructions === "짧게 답할 것"
    && copyRoutine?.mode === "report" && copyRoutine?.goal === "보고가 끝나면 그만" && copyRoutine?.prompt === "여러 줄\n프롬프트";
  // the text itself keeps a secret from leaving
  await api("/api/bots", { method: "POST", body: JSON.stringify({ name: "비밀봇", emoji: "🤫", persona: "key sk-" + "a".repeat(30) }) });
  const again = await (await fetch(`${BASE}/api/teams/export`)).text();
  await api(`/api/bots/${b.body.id}`, { method: "DELETE" });
  record("a team exported and imported again comes back the same",
    exported.status === 200 && rt.status === 201 && same && /REDACTED/.test(again) && !again.includes("sk-" + "a".repeat(30)),
    `export=${exported.status} | preview: ${shown?.emoji} ${shown?.name}, persona intact=${shown?.persona === persona}, channel ${shownChannel?.responderMode}, routine ${shownRoutine?.mode}/${shownRoutine?.goal} | imported=${imported.status}, bots named 왕복봇=${copies.length}, channels=${copyChannels.length}, routines named 왕복 루틴=${copyRoutines.length} (none with the ⏰ marker=${marked === 0}), copy ${copy?.emoji} "${copy?.name}" persona intact=${copy?.persona === persona}, channel ${copyChannel?.responder_mode}, routine ${copyRoutine?.mode}/${copyRoutine?.goal} | a key in a persona is redacted=${/REDACTED/.test(again)}`);
}

// 51. a page on another site cannot talk to this server — REST or socket
{
  const evil = "https://evil.example";
  const own = `http://127.0.0.1:${PORT}`;
  const count = async () => ((await api("/api/bootstrap")).body as { bots: unknown[] }).bots.length;
  const before = await count();
  // what a browser page on another site can send without any preflight
  const cross = await fetch(`${BASE}/api/bots`, { method: "POST", headers: { "content-type": "text/plain", origin: evil }, body: JSON.stringify({ name: "침입봇" }) });
  const opaque = await fetch(`${BASE}/api/bots`, { method: "POST", headers: { "content-type": "text/plain", origin: "null" }, body: JSON.stringify({ name: "투명출처봇" }) });
  const crossGet = await fetch(`${BASE}/api/bot-templates`, { headers: { origin: evil } });
  const afterAttacks = await count();
  // what the server's own page sends, and what curl sends
  const same = await fetch(`${BASE}/api/bots`, { method: "POST", headers: { "content-type": "application/json", origin: own }, body: JSON.stringify({ name: "같은출처봇", emoji: "🏠" }) });
  const noOrigin = await fetch(`${BASE}/api/bots`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "컬봇", emoji: "⌨️" }) });
  const after = await count();
  // the socket has no same-origin rule in the browser: it has to have one here
  const WebSocket2 = (await import("ws")).default;
  const open = (origin: string) => new Promise<{ status: string; seen: string[] }>((resolve) => {
    const ws = new WebSocket2(`ws://127.0.0.1:${PORT}/ws`, { origin });
    const seen: string[] = [];
    ws.on("message", (d) => seen.push(String(d).slice(0, 40)));
    ws.on("open", () => { setTimeout(() => { ws.close(); resolve({ status: "open", seen }); }, 400); });
    ws.on("unexpected-response", (_req, res) => resolve({ status: `refused ${res.statusCode}`, seen }));
    ws.on("error", () => resolve({ status: "error", seen }));
  });
  // What the browser itself says (Sec-Fetch-Site, which a page cannot set) outranks the Host:
  const viaProxy = await fetch(`${BASE}/api/bots`, { method: "POST", headers: { "content-type": "application/json", origin: "https://bots.example.com", host: "127.0.0.1:8940", "sec-fetch-site": "same-origin" }, body: JSON.stringify({ name: "프록시뒤봇", emoji: "🔁" }) });
  const browserSaysOther = await fetch(`${BASE}/api/bots`, { method: "POST", headers: { "content-type": "application/json", origin: `http://127.0.0.1:${PORT}`, "sec-fetch-site": "cross-site" }, body: JSON.stringify({ name: "다른사이트봇" }) });
  const otherPort = await fetch(`${BASE}/api/bots`, { method: "POST", headers: { "content-type": "application/json", origin: `http://127.0.0.1:${PORT}`, host: `127.0.0.1:${PORT}`, "sec-fetch-site": "same-site" }, body: JSON.stringify({ name: "다른포트봇" }) });
  const afterVerdicts = ((await api("/api/bootstrap")).body as { bots: unknown[] }).bots.length;
  const viaProxyBot = ((await api("/api/bootstrap")).body as { bots: { id: string; name: string }[] }).bots.find((b) => b.name === "프록시뒤봇");
  if (viaProxyBot) await api(`/api/bots/${viaProxyBot.id}`, { method: "DELETE" });
  const foreignSocket = await open(evil);
  const ownSocket = await open(own);
  for (const name of ["같은출처봇", "컬봇"]) {
    const row = ((await api("/api/bootstrap")).body as { bots: { id: string; name: string }[] }).bots.find((b) => b.name === name);
    if (row) await api(`/api/bots/${row.id}`, { method: "DELETE" });
  }
  record("a page on another site cannot talk to this server: its requests are refused, its socket is refused, and nothing is made",
    cross.status === 403 && opaque.status === 403 && crossGet.status === 403 && afterAttacks === before && same.status === 201 && noOrigin.status === 201 && after === before + 2
      && viaProxy.status === 201 && browserSaysOther.status === 403 && otherPort.status === 403 && afterVerdicts === after + 1
      && foreignSocket.status === "refused 403" && foreignSocket.seen.length === 0 && ownSocket.status === "open" && ownSocket.seen.some((m) => m.includes("hello")),
    `POST from another site=${cross.status}, with an opaque origin=${opaque.status}, GET from it=${crossGet.status}, bots made by them=${afterAttacks - before} | own origin=${same.status}, no origin (curl)=${noOrigin.status} | the browser's own word: its page behind a Host-rewriting proxy=${viaProxy.status}, "cross-site" although Origin matches=${browserSaysOther.status}, "same-site" (another port)=${otherPort.status}, bots made by those=${afterVerdicts - after} | socket from another site: ${foreignSocket.status}, ${foreignSocket.seen.length} messages seen; own socket: ${ownSocket.status}`);
}

// 52. the socket path the API document describes (chat.send) was never run by any check
{
  const WebSocket2 = (await import("ws")).default;
  const ws = new WebSocket2(`ws://127.0.0.1:${PORT}/ws`);
  const events: Record<string, unknown>[] = [];
  ws.on("message", (d) => { try { events.push(JSON.parse(String(d)) as Record<string, unknown>); } catch { /* not json */ } });
  await new Promise<void>((resolve, reject) => { ws.on("open", () => resolve()); ws.on("error", reject); });
  const b = await newBot("WsBot", "📡");
  ws.send(JSON.stringify({ type: "chat.send", conversationId: b.body.conversationId, content: "기억해: 소켓으로 보낸 메시지" }));
  ws.send(JSON.stringify({ type: "chat.send", conversationId: "no-such-conversation", content: "어디로?" }));
  const accepted = await waitFor(async () => events.some((e) => e.type === "chat.accepted" && e.conversationId === b.body.conversationId), 10_000, "chat.accepted");
  const jobId = events.find((e) => e.type === "chat.accepted")?.jobId as string | undefined;
  const outcome = jobId ? await waitJobDone(jobId, 60_000) : "timeout";
  // read after the exchange: the frames of a socket arrive a moment after it opens
  const hello = events.some((e) => e.type === "hello");
  const refused = events.some((e) => e.type === "chat.error" && e.conversationId === "no-such-conversation" && e.error === "conversation not found");
  const said = (await messagesOf(b.body.conversationId)).some((m) => m.role === "user" && m.content.includes("소켓으로 보낸 메시지"));
  ws.close();
  await api(`/api/bots/${b.body.id}`, { method: "DELETE" });
  record("the documented socket path works: chat.send over the WebSocket is accepted, run and kept, and an unknown conversation is refused",
    hello && accepted && outcome === "done" && said && refused,
    `hello=${hello} accepted=${accepted} job=${outcome} message kept=${said} unknown conversation → chat.error=${refused}`);
}

// 53. a run that never settles ended with an empty message: the transcript just stopped
{
  const b = await newBot("LoopBot", "🔁");
  const sent = await api(`/api/conversations/${b.body.conversationId}/messages`, { method: "POST", body: JSON.stringify({ content: "loopforever" }) });
  const outcome = await waitJobDone(sent.body.jobId, 60_000);
  const msgs = await messagesOf(b.body.conversationId);
  const last = msgs.filter((m) => m.role === "assistant").at(-1);
  const calls = msgs.filter((m) => m.role === "tool").length;
  await api(`/api/bots/${b.body.id}`, { method: "DELETE" });
  record("a run that keeps calling tools is stopped at the limit with an explanation the person can read",
    outcome === "done" && calls === 12 && Boolean(last?.content.includes("멈췄습니다")),
    `job=${outcome} tool calls=${calls} last message=${JSON.stringify(last?.content.slice(0, 48))}`);
}

// 54. a failed call was answered with what the call would have returned, and that answer was kept
{
  const b = await newBot("NudgeBot", "🪃");
  const sent = await api(`/api/conversations/${b.body.conversationId}/messages`, { method: "POST", body: JSON.stringify({ content: "failthen" }) });
  const outcome = await waitJobDone(sent.body.jobId, 60_000);
  const msgs = await messagesOf(b.body.conversationId);
  const answers = msgs.filter((m) => m.role === "assistant" && m.content.trim());
  const failed = msgs.some((m) => m.role === "tool" && m.tool_name === "search.web" && m.meta?.includes('"ok":false'));
  await api(`/api/bots/${b.body.id}`, { method: "DELETE" });
  record("an answer that follows a failed call is asked for again: only the second one is kept, and the failed call is on record",
    outcome === "done" && answers.length === 1 && answers[0].content.startsWith("[nudged]") && failed,
    `job=${outcome} answers kept=${answers.length} first=${JSON.stringify(answers[0]?.content.slice(0, 30))} failed call on record=${failed}`);
  record("a turn that ends with a tool that never ran well says so, whatever the model said last",
    Boolean(answers[0]?.content.includes("도구 search.web 없이 끝났습니다")),
    JSON.stringify(answers[0]?.content.slice(-70)));

  const plain = await newBot("PlainBot", "✅");
  const s2 = await api(`/api/conversations/${plain.body.conversationId}/messages`, { method: "POST", body: JSON.stringify({ content: "mcp" }) });
  await waitJobDone(s2.body.jobId, 60_000);
  const kept = (await messagesOf(plain.body.conversationId)).filter((m) => m.role === "assistant" && m.content.trim());
  await api(`/api/bots/${plain.body.id}`, { method: "DELETE" });
  record("an answer after a call that ran well is kept as it is, without being asked for again",
    kept.length === 1 && !kept[0].content.includes("[nudged]"),
    `answers kept=${kept.length} first=${JSON.stringify(kept[0]?.content.slice(0, 40))}`);
}

// 55. asked to look something up, the model answered from memory with a source of its own
{
  const b = await newBot("LookupBot", "🔎");
  const sent = await say(b.body.conversationId, "skipsearch 검색해줘: model context protocol의 출처를 알려줘");
  const outcome = await waitJobDone(sent.body.jobId, 60_000);
  const msgs = await messagesOf(b.body.conversationId);
  const answers = msgs.filter((m) => m.role === "assistant" && m.content.trim());
  const searched = msgs.some((m) => m.role === "tool" && m.tool_name === "search.web");
  await api(`/api/bots/${b.body.id}`, { method: "DELETE" });
  record("an answer to a request to look something up that looked nothing up is asked for again: the search is run, only the second answer is kept",
    outcome === "done" && searched && answers.length === 1 && answers[0].content.includes("[nudged]"),
    `job=${outcome} searched=${searched} answers kept=${answers.length} first=${JSON.stringify(answers[0]?.content.slice(0, 40))}`);
}

// 57. asked to look something up, the model would not call the search even when that was all it could do
{
  const b = await newBot("RunItBot", "🔎");
  const sent = await say(b.body.conversationId, "nosearch 검색해줘: model context protocol");
  const outcome = await waitJobDone(sent.body.jobId, 60_000);
  const msgs = await messagesOf(b.body.conversationId);
  const answers = msgs.filter((m) => m.role === "assistant" && m.content.trim());
  const search = msgs.find((m) => m.role === "tool" && m.tool_name === "search.web");
  await api(`/api/bots/${b.body.id}`, { method: "DELETE" });
  record("a lookup the model will not run is run for it: the search is on record as a call, and the answer comes after it",
    outcome === "done" && Boolean(search) && answers.length === 1,
    `job=${outcome} search call kept=${Boolean(search)} answers kept=${answers.length} query=${JSON.stringify(String(search?.tool_args ?? "").slice(0, 60))}`);
}

// 58. a model that repeated itself was given three minutes before the call was given up
{
  const t0 = Date.now();
  const s = await send(fixProviderBotConv, "runaway test");
  const ms = Date.now() - t0;
  // listed newest first
  const job = ((await api("/api/queue")).body as { conversation_id: string; result: string | null }[]).find((j) => j.conversation_id === fixProviderBotConv);
  const kept = (await messagesOf(fixProviderBotConv)).filter((m) => m.role === "assistant" && m.content.includes("base64"));
  record("a response that repeats itself is cut off at once, and the turn ends with the reason",
    s.status === "error" && ms < 20_000 && /반복 출력/.test(String(job?.result ?? "")) && kept.length === 0,
    `job=${s.status} after ${ms}ms; reason=${JSON.stringify(String(job?.result ?? "").slice(0, 50))}; any of it kept=${kept.length}`);
}

// 59. a model server that lost one request (its runner was killed) failed the whole turn
{
  const before = fixture!.calls.chat.length;
  const s = await send(fixProviderBotConv, "hiccup test");
  const msgs = await messagesOf(fixProviderBotConv);
  const reply = [...msgs].reverse().find((m) => m.role === "assistant" && m.content.includes("fixture-after-hiccup"));
  record("a request the model server lost is sent once more, and the turn is answered",
    s.status === "done" && Boolean(reply) && fixture!.calls.chat.length - before === 2,
    `job=${s.status} answered=${Boolean(reply)} requests made=${fixture!.calls.chat.length - before}`);
}

// 56. a model response with neither text nor a tool call was stored as an empty answer
{
  const b = await newBot("BlankBot", "⬜");
  const once = await say(b.body.conversationId, "blankonce 안녕");
  await waitJobDone(once.body.jobId, 60_000);
  const first = (await messagesOf(b.body.conversationId)).filter((m) => m.role === "assistant" && m.content.trim());
  const twice = await say(b.body.conversationId, "blanktwice 안녕");
  await waitJobDone(twice.body.jobId, 60_000);
  const all = (await messagesOf(b.body.conversationId)).filter((m) => m.role === "assistant");
  await api(`/api/bots/${b.body.id}`, { method: "DELETE" });
  record("a model response with neither text nor a tool call is asked for again, and then said plainly",
    first.length === 1 && !first[0].content.includes("아무 내용 없이") && all.filter((m) => m.content.includes("아무 내용 없이 응답했습니다")).length === 1 && all.every((m) => m.content.trim()),
    `after one blank: ${JSON.stringify(first[0]?.content.slice(0, 30))} | empty answers stored=${all.filter((m) => !m.content.trim()).length} | said plainly=${all.filter((m) => m.content.includes("아무 내용 없이")).length}`);
}

// ---------------------------------------------------------------- teardown + report

async function teardown(code: number): Promise<never> {
  await stopServer();
  fixture.server.close();
  try {
    await fsp.rm(dataDir, { recursive: true, force: true });
  } catch {
    /* temp dir cleanup best-effort */
  }
  process.exit(code);
}

await stopServer();
fixture.server.close();
const failed = results.filter((r) => !r.pass);
console.log(`\n=== ${results.length - failed.length}/${results.length} passed ===`);
for (const f of failed) console.log(`FAILED: ${f.name} — ${f.evidence}`);
await teardown(failed.length > 0 ? 1 : 0);
