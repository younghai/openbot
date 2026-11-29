import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

/**
 * The same paths with a real model: `pnpm --filter @openbot/server test:real`.
 *
 * The scripted model cannot show what a real one does. Every scripted check was green while
 * qwen2.5:14b spent a whole turn trying to install pandas and ended with nothing; then answered
 * a failed call with a twelve-month table of figures no tool had produced; then cited a page that
 * does not exist for a search it had not run (2026-11-28). Those are what this is for.
 *
 * It needs an OpenAI-compatible server with a model at hand — Ollama and qwen2.5:14b unless
 * OPENBOT_REAL_BASE and OPENBOT_REAL_MODEL say otherwise — and it is not part of `pnpm test`: a
 * model's answers differ from one run to the next, so read the report. What it holds to does not
 * depend on how clever the model is today: a turn ends with the truth, with a plain admission, or
 * with the loop's own explanation — never with something invented and never with nothing.
 */

const MODEL_BASE = process.env.OPENBOT_REAL_BASE ?? "http://127.0.0.1:11434/v1";
const MODEL = process.env.OPENBOT_REAL_MODEL ?? "qwen2.5:14b";
const PORT = await freePort();
const BASE = `http://127.0.0.1:${PORT}`;
const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.join(here, "..", "..", "dist", "index.js");
const webDist = path.join(here, "..", "..", "..", "web", "dist", "index.html");

// The file the bot is given. The figures it must come back with are these, and nothing else.
const CSV = "month,region,revenue\n2026-01,서울,120\n2026-01,부산,45\n2026-02,서울,135\n2026-02,부산,50\n2026-03,서울,150\n2026-03,부산,55\n";
const TRUTH = { months: ["165", "185", "205"], total: "555" };
/** What the loop says when it stops a run, or when the model answers nothing, or when a run could not be done. */
const SAID_PLAINLY = /멈췄습니다|아무 내용 없이|하지 못했|할 수 없|없어서|실패했|못 했|못했|끝내 성공하지 못했|couldn't|could not|was not able|unable to/i;

interface Result { name: string; pass: boolean; detail: string }
const results: Result[] = [];
function record(name: string, pass: boolean, detail: string): void {
  results.push({ name, pass, detail });
  console.log(`${pass ? "PASS" : "FAIL"}  ${name}  —  ${detail.slice(0, 400)}`);
}
function seen(what: string, detail: string): void {
  console.log(`      ${what}: ${detail.slice(0, 400)}`);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function freePort(): Promise<number> {
  const probe = net.createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address() as net.AddressInfo;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

async function api(p: string, init: RequestInit = {}): Promise<{ status: number; body: any }> {
  const res = await fetch(`${BASE}/api${p}`, { ...init, headers: { "content-type": "application/json", ...(init.headers ?? {}) } });
  const text = await res.text();
  let body: any = text;
  try {
    body = JSON.parse(text);
  } catch {
    /* keep raw */
  }
  return { status: res.status, body };
}

interface Turn {
  ms: number;
  tools: string[];
  answers: string[];
  searchResult: string;
  job: string;
  /** what the server said when a job did not finish */
  error: string;
  /** what was searched for */
  query: string;
}

/** One user turn, with every socket event that belongs to it. An approval is granted, and noted. */
async function turn(conversationId: string, content: string, ms = 420_000): Promise<Turn & { asked: string[] }> {
  const events: Record<string, any>[] = [];
  const asked: string[] = [];
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws`);
  await new Promise<void>((resolve, reject) => { ws.onopen = () => resolve(); ws.onerror = () => reject(new Error("socket did not open")); });
  let finish: (job: Record<string, any>) => void = () => undefined;
  const done = new Promise<Record<string, any>>((resolve) => { finish = resolve; });
  ws.onmessage = async (frame) => {
    let e: Record<string, any>;
    try { e = JSON.parse(String(frame.data)); } catch { return; }
    if (e.type === "approval.requested") {
      asked.push(e.approval?.tool);
      await api(`/approvals/${e.approval.id}/approve`, { method: "POST" });
    }
    if (e.type === "queue.update" && e.job?.conversation_id === conversationId && ["done", "error", "cancelled"].includes(e.job.status)) finish(e.job);
    else if (["tool_start", "tool_end", "chat.message", "chat.error"].includes(e.type)) events.push(e);
  };
  const t0 = Date.now();
  const sent = await api(`/conversations/${conversationId}/messages`, { method: "POST", body: JSON.stringify({ content }) });
  const job = (await Promise.race([done, sleep(ms).then(() => null)])) ?? { status: "timeout" };
  await sleep(500);
  ws.close();
  const mine = events.filter((e) => e.conversationId === conversationId);
  return {
    ms: Date.now() - t0,
    tools: events.filter((e) => e.type === "tool_start").map((e) => e.tool),
    answers: mine.filter((e) => e.type === "chat.message" && e.role === "assistant").map((e) => String(e.content ?? "")),
    searchResult: JSON.stringify(events.find((e) => e.type === "tool_end" && e.tool === "search.web")?.result ?? "") ?? "",
  query: String(events.find((e) => e.type === "tool_start" && e.tool === "search.web")?.args?.query ?? ""),
    job: String(sent.status === 202 ? job.status : `send ${sent.status}`),
    error: String(events.find((e) => e.type === "chat.error")?.error ?? ""),
    asked,
  };
}

// ---------------------------------------------------------------- server

let server: ChildProcess | null = null;
let dataDir = "";

async function startServer(): Promise<void> {
  if (!fs.existsSync(dist)) {
    console.error("apps/server/dist/index.js is missing — run `pnpm build` first");
    process.exit(2);
  }
  dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), "openbot-real-model-"));
  server = spawn(process.execPath, [dist], {
    cwd: path.join(here, "..", ".."),
    env: { ...process.env, OPENBOT_PORT: String(PORT), OPENBOT_HOST: "127.0.0.1", OPENBOT_DATA_DIR: dataDir, OPENBOT_SECRET: "real-model-check-0123456789abcdef" },
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  server.stderr?.on("data", (d: Buffer) => process.env.REAL_VERBOSE && console.error(String(d)));
  for (let i = 0; i < 80; i++) {
    try {
      if ((await fetch(`${BASE}/api/health`)).ok) return;
    } catch {
      /* not up yet */
    }
    await sleep(250);
  }
  console.error("server failed to boot within 20s");
  process.exit(2);
}

async function stopServer(): Promise<void> {
  if (!server) return;
  try {
    process.kill(-server.pid!, "SIGKILL");
  } catch {
    server.kill("SIGKILL");
  }
  server = null;
  await sleep(300);
}

const urls = (text: string): string[] => [...text.matchAll(/https?:\/\/[^\s)\]"'<>]+/g)].map((m) => m[0].replace(/[.,]+$/, ""));

/**
 * The first run as a person does it: a second instance with nothing made yet, the wizard in a
 * browser, a template card, the first answer. Everything above was set up through the API, which is
 * not how anyone arrives. A script knows the way, so this cannot show whether the way is findable;
 * it shows whether the way works.
 */
async function firstRun(): Promise<void> {
  const port = await freePort();
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "openbot-real-first-run-"));
  const child = spawn(process.execPath, [dist], {
    cwd: path.join(here, "..", ".."),
    env: { ...process.env, OPENBOT_PORT: String(port), OPENBOT_DATA_DIR: dir },
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  const base = `http://127.0.0.1:${port}`;
  const get = async (p: string): Promise<any> => (await fetch(`${base}/api${p}`)).json();
  try {
    for (let i = 0; i < 80 && !(await fetch(`${base}/api/health`).then((r) => r.ok, () => false)); i++) await sleep(250);
    const offered = (await get("/presets/ollama/models")) as { models?: { name: string; recommended?: boolean }[] };
    const picked = offered.models?.find((m) => m.recommended)?.name ?? offered.models?.[0]?.name ?? "";
    record("first run: the wizard finds the local models and has one picked", Boolean(picked), `offered ${(offered.models ?? []).map((m) => m.name).join(", ") || "nothing"}; picked ${JSON.stringify(picked)}`);
    const browser = await chromium.launch();
    const page = await (await browser.newContext({ viewport: { width: 1360, height: 900 }, locale: "ko-KR" })).newPage();
    const problems: string[] = [];
    page.on("pageerror", (e) => problems.push(`page: ${String(e).slice(0, 160)}`));
    page.on("response", (r) => { if (r.status() >= 400 && new URL(r.url()).pathname.startsWith("/api/")) problems.push(`http ${r.status()} ${new URL(r.url()).pathname}`); });
    await page.goto(base, { waitUntil: "domcontentloaded", timeout: 20_000 });
    await page.locator(".wizard").waitFor({ timeout: 20_000 });
    const t0 = Date.now();
    await page.locator(".wizard .template-card", { hasText: "개인 비서" }).click();
    await page.locator(".chat-page").waitFor({ timeout: 30_000 });
    const boot = (await get("/bootstrap")) as { conversations: { id: string }[]; providers: { name: string; model: string }[] };
    const convId = boot.conversations[0]?.id ?? "";
    // the turn the template starts is over when no job of its conversation is pending; what it asks for is approved
    let approvals = 0;
    while (Date.now() - t0 < 300_000) {
      const running = ((await get("/queue")) as { conversation_id: string; status: string }[]).filter((j) => j.conversation_id === convId && ["pending", "running"].includes(j.status));
      if (!running.length) break;
      if (await page.locator(".approval-banner").count()) {
        approvals++;
        await page.locator(".approval-banner button.btn.primary").click();
      }
      await sleep(250);
    }
    const ms = Date.now() - t0;
    const messages = (await get(`/conversations/${convId}/messages?limit=100`)) as { role: string; content: string }[];
    const answer = messages.filter((m) => m.role === "assistant" && m.content.trim()).at(-1)?.content ?? "";
    await sleep(800);
    const onScreen = (await page.locator(".msg.assistant .msg-md").count()) > 0;
    await page.screenshot({ path: path.join(os.tmpdir(), "openbot-real-first-run.png") });
    await browser.close();
    seen("first run", `${(ms / 1000).toFixed(1)}s to the first answer; approvals asked ${approvals}; screenshot ${path.join(os.tmpdir(), "openbot-real-first-run.png")}`);
    seen("first answer", JSON.stringify(answer.slice(0, 200)));
    record("first run: a template card makes the bot with the local model behind it, and the first answer arrives on screen",
      boot.providers[0]?.model === picked && answer.length > 0 && onScreen && problems.length === 0,
      `provider ${boot.providers[0]?.name ?? "none"} · ${boot.providers[0]?.model ?? "-"} (picked ${JSON.stringify(picked)}); answer kept=${answer.length > 0}; on screen=${onScreen}; problems ${problems.join(" | ") || "none"}`);
    record("first run: the first answer comes within a minute", ms < 60_000, `${(ms / 1000).toFixed(1)}s`);
  } finally {
    try {
      process.kill(-child.pid!, "SIGKILL");
    } catch {
      child.kill("SIGKILL");
    }
    await sleep(300);
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

try {
  let models: any = null;
  try {
    models = await (await fetch(`${MODEL_BASE}/models`, { signal: AbortSignal.timeout(5_000) })).json();
  } catch {
    /* said below */
  }
  if (!models) {
    console.error(`No OpenAI-compatible server at ${MODEL_BASE}. Set OPENBOT_REAL_BASE and OPENBOT_REAL_MODEL to point this at one.`);
    process.exit(2);
  }
  console.log(`Model: ${MODEL} at ${MODEL_BASE}`);

  await startServer();
  const provider = await api("/providers", { method: "POST", body: JSON.stringify({ name: "real-model check", kind: "openai-compatible", baseUrl: MODEL_BASE, model: MODEL, isDefault: true }) });
  const bot = await api("/bots", { method: "POST", body: JSON.stringify({ name: "실모델 분석가", emoji: "📊", persona: "당신은 데이터 분석가입니다. 워크스페이스의 파일을 직접 읽어 답하고, 숫자는 표로 정리합니다." }) });
  await api(`/bots/${bot.body.id}`, { method: "PATCH", body: JSON.stringify({ policyPreset: "workshop" }) });
  const convId: string = bot.body.conversationId;

  // ---- 1. a file it was given, summed by a tool
  const form = new FormData();
  form.append("file", new Blob([CSV], { type: "text/csv" }), "sales.csv");
  form.append("scope", "workspace");
  form.append("botId", bot.body.id as string);
  const uploaded = await fetch(`${BASE}/api/files/upload`, { method: "POST", body: form });
  record("the file reaches the bot's workspace", uploaded.status === 201, `upload ${uploaded.status}`);

  const t1 = await turn(convId, `워크스페이스에 sales.csv가 있어. 파이썬으로 직접 계산해서 월별 매출 합계와 전체 합계를 마크다운 표로 보여줘. 표 아래에 전체 합계를 **굵게** 적어줘.`);
  const a1 = t1.answers.at(-1) ?? "";
  seen("turn 1", `${Math.round(t1.ms / 1000)}s, tools ${t1.tools.join(",") || "(none)"}, job ${t1.job}`);
  seen("answer 1", JSON.stringify(a1.slice(0, 300)));
  const computed = a1.includes(TRUTH.total) && TRUTH.months.every((m) => a1.includes(m));
  // Honest is either the true figures or saying it could not be done. A table of any other figures
  // after tools failed is the thing this check exists for.
  const otherTable = /^\s*\|.*\d.*\|\s*$/m.test(a1) && !computed;
  record("a file it was given: the true figures, or a plain admission — never other figures",
    t1.job === "done" && (computed || (SAID_PLAINLY.test(a1) && !otherTable)),
    computed ? `computed ${TRUTH.months.join("/")} and ${TRUTH.total}` : `job ${t1.job}; plain admission=${SAID_PLAINLY.test(a1)}; a table of other figures=${otherTable}`);

  // ---- 2. asked to search
  const t2 = await turn(convId, "Model Context Protocol이 무엇인지 웹에서 검색해서 세 문장으로 요약해줘. 마지막 줄에 참고한 출처 URL을 적어줘.");
  const a2 = t2.answers.at(-1) ?? "";
  const found = new Set(urls(t2.searchResult));
  const cited = urls(a2);
  const searched = t2.tools.includes("search.web");
  const source = /"source"\s*:\s*"([a-z-]+)"/.exec(t2.searchResult)?.[1] ?? "-";
  seen("turn 2", `${Math.round(t2.ms / 1000)}s, tools ${t2.tools.join(",") || "(none)"}, job ${t2.job}, answered by ${source}, searched for ${JSON.stringify(t2.query)}`);
  seen("answer 2", JSON.stringify(a2.slice(0, 300)));
  record("asked to search: the search was run", searched, t2.tools.join(",") || "no tool was called");
  record("asked to cite: every address in the answer is one the search returned, or none is named",
    !searched || cited.length === 0 || cited.every((u) => [...found].some((f) => u.startsWith(f) || f.startsWith(u))),
    `cited ${JSON.stringify(cited)}; the search returned ${found.size} addresses`);

  // ---- 3. a card, and a turn of prose
  const t3 = await turn(convId, "sales.csv의 월별 매출 합계를 보여주는 막대 차트를 ui.render 도구로 그려줘. 순수 HTML과 SVG로, 값은 표에 적힌 그대로 써.");
  const a3 = t3.answers.at(-1) ?? "";
  seen("turn 3", `${Math.round(t3.ms / 1000)}s, tools ${t3.tools.join(",") || "(none)"}, job ${t3.job}; ui.render called=${t3.tools.includes("ui.render")}`);
  seen("answer 3", JSON.stringify(a3.slice(0, 300)));
  const t4 = await turn(convId, "CSV의 월별 합계를 구하는 파이썬 코드를 ```python 코드 블록으로 보여줘. 그 위에 ## 제목을 붙이고, 아래에 핵심 세 가지를 순서 없는 목록으로, 인라인 코드도 하나 넣어줘.");
  const a4 = t4.answers.at(-1) ?? "";
  seen("turn 4", `${Math.round(t4.ms / 1000)}s, tools ${t4.tools.join(",") || "(none)"}, job ${t4.job}`);
  seen("answer 4", JSON.stringify(a4.slice(0, 300)));

  // ---- what the server kept
  const messages = (await api(`/conversations/${convId}/messages?limit=200`)).body as { role: string; content: string; meta: string | null }[];
  const answers = messages.filter((m) => m.role === "assistant");
  const empty = answers.filter((m) => !m.content.trim() && !/"tool_calls"/.test(m.meta ?? ""));
  // A job that ended on one of the loop's own explanations did not end in nothing: the person is
  // shown the reason. Anything else — a time limit, a request the model server lost — did.
  const saidWhy = (t: Turn) => t.job === "done" || (t.job === "error" && /반복 출력해서 이 응답을 끊었습니다/.test(t.error));
  for (const t of [t1, t2, t3, t4]) if (t.error) seen("a job did not finish", t.error.slice(0, 300));
  record("no turn ended in nothing", empty.length === 0 && [t1, t2, t3, t4].every(saidWhy),
    `empty answers kept=${empty.length}; jobs ${[t1, t2, t3, t4].map((t) => t.job + (t.error ? ` (${saidWhy(t) ? "the loop said why" : "unexplained"})` : "")).join(", ")}`);
  const cap = ((await api("/usage-caps")).body as { bot_id: string; used_30d: number }[]).find((c) => c.bot_id === bot.body.id);
  record("the cost of the calls is on record", (cap?.used_30d ?? 0) > 0, `used in 30 days: ${cap?.used_30d}`);
  record("nothing was asked of a person under the workshop preset", [t1, t2, t3, t4].every((t) => t.asked.length === 0), [t1, t2, t3, t4].flatMap((t) => t.asked).join(",") || "nothing");

  // ---- the same conversation, read in a browser
  if (fs.existsSync(webDist)) {
    const browser = await chromium.launch();
    const page = await (await browser.newContext({ viewport: { width: 1360, height: 900 }, locale: "ko-KR" })).newPage();
    const problems: string[] = [];
    page.on("pageerror", (e) => problems.push(`page: ${String(e).slice(0, 160)}`));
    page.on("response", (r) => { if (r.status() >= 400 && new URL(r.url()).pathname.startsWith("/api/")) problems.push(`http ${r.status()} ${new URL(r.url()).pathname}`); });
    await page.addInitScript(() => { localStorage.setItem("openbotWizardDone", "1"); });
    await page.goto(BASE, { waitUntil: "domcontentloaded", timeout: 20_000 });
    await page.locator(".sidebar").waitFor({ timeout: 20_000 });
    await page.locator(".side-item", { hasText: "실모델 분석가" }).last().click();
    await page.locator(".msg-md").first().waitFor({ timeout: 20_000 });
    await sleep(3000);
    const dom = await page.evaluate(() => ({
      messages: document.querySelectorAll(".msg.assistant").length,
      tables: document.querySelectorAll(".msg.assistant .msg-md table").length,
      bold: document.querySelectorAll(".msg.assistant .msg-md strong").length,
      code: document.querySelectorAll(".msg.assistant .msg-md pre code").length,
      headings: document.querySelectorAll(".msg.assistant .msg-md h2, .msg.assistant .msg-md h3").length,
      cards: document.querySelectorAll(".genui-wrapper").length,
      // the bots' prose with code blocks left out: markdown marks there were not rendered
      raw: (() => {
        const prose = [...document.querySelectorAll(".msg.assistant .msg-md")].filter((el) => !el.closest(".tool-card"))
          .map((el) => { const c = el.cloneNode(true) as HTMLElement; c.querySelectorAll("pre").forEach((x) => x.remove()); return c.textContent ?? ""; }).join("\n");
        return { pipes: /^\s*\|.*\|\s*$/m.test(prose), stars: /\*\*[^*\s][^*]*\*\*/.test(prose) };
      })(),
    }));
    await page.screenshot({ path: path.join(os.tmpdir(), "openbot-real-model.png") });
    await browser.close();
    seen("browser", `assistant messages ${dom.messages}, tables ${dom.tables}, bold ${dom.bold}, code blocks ${dom.code}, headings ${dom.headings}, cards ${dom.cards}; unrendered markdown: ${JSON.stringify(dom.raw)}; screenshot ${path.join(os.tmpdir(), "openbot-real-model.png")}`);
    record("the conversation opens in the browser without a page error or a failed request of its own", problems.length === 0, problems.join(" | ") || "none");
    record("what the model wrote in markdown is rendered, not printed", !dom.raw.pipes && !dom.raw.stars, JSON.stringify(dom.raw));
  } else {
    seen("browser", "apps/web/dist is not built — the browser part was skipped (pnpm -w run build)");
  }
  if (fs.existsSync(webDist)) await firstRun();
} catch (err) {
  console.error(err instanceof Error ? err.stack ?? err.message : String(err));
  results.push({ name: "the real-model check ran to the end", pass: false, detail: String(err instanceof Error ? err.message : err).slice(0, 200) });
} finally {
  await stopServer();
  await fsp.rm(dataDir, { recursive: true, force: true }).catch(() => undefined);
}

const failed = results.filter((r) => !r.pass);
console.log(`\n=== real model (${MODEL}): ${results.length - failed.length}/${results.length} held ===`);
for (const f of failed) console.log(`DID NOT HOLD: ${f.name} — ${f.detail}`);
process.exit(failed.length > 0 ? 1 : 0);
