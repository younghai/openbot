import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import { startFixtures } from "./fixtures.js";

/**
 * Browser gate for the web client: `pnpm --filter @openbot/server test:ui`.
 *
 * Builds nothing itself — the npm script builds the workspace first — then starts the compiled
 * server on a throwaway data dir, drives the real pages in Chromium and exits non-zero when a
 * check fails. It exists because the HTTP matrix cannot see what the user sees: markdown printed
 * as plain text, a button that never appeared, a page everyone landed on by mistake and a first
 * screen carrying 620 kB were all found by hand, in a browser, after the matrix was green.
 *
 * Everything runs offline: the model is the fixture's mock, and the message it is sent triggers a
 * local tool only.
 */

// Asked from the OS, not picked at random: a random pick in a fixed range hit another project's
// server on this machine once every 90 runs, and the gate then died with "server failed to boot".
const PORT = await freePort();
const BASE = `http://127.0.0.1:${PORT}`;
const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.join(here, "..", "..", "dist", "index.js");

interface Result { name: string; pass: boolean; detail: string }
const results: Result[] = [];
function record(name: string, pass: boolean, detail: string): void {
  results.push({ name, pass, detail });
  console.log(`${pass ? "PASS" : "FAIL"}  ${name}  —  ${detail.slice(0, 240)}`);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A port nothing listens on: bound for a moment, then released. */
async function freePort(): Promise<number> {
  const probe = net.createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address() as net.AddressInfo;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

async function api(p: string, init: RequestInit = {}): Promise<{ status: number; body: any }> {
  const res = await fetch(`${BASE}${p}`, { ...init, headers: { "content-type": "application/json", ...(init.headers ?? {}) } });
  const text = await res.text();
  let body: any = text;
  try {
    body = JSON.parse(text);
  } catch {
    /* keep raw */
  }
  return { status: res.status, body };
}

async function waitFor(pred: () => Promise<boolean> | boolean, ms: number, label: string): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await pred()) return true;
    await sleep(250);
  }
  console.error(`  (timed out: ${label})`);
  return false;
}

/** No pending or running job for the conversation. */
const idle = (convId: string) => api("/api/queue").then((r) => !(r.body as { conversation_id: string; status: string }[]).some((j) => j.conversation_id === convId && ["pending", "running"].includes(j.status)));

// ---------------------------------------------------------------- server

let server: ChildProcess | null = null;
let dataDir = "";
let fixture: Awaited<ReturnType<typeof startFixtures>> | null = null;

async function startServer(extraEnv: Record<string, string> = {}): Promise<void> {
  if (!fs.existsSync(dist)) {
    console.error("apps/server/dist/index.js is missing — run `pnpm build` first");
    process.exit(2);
  }
  server = spawn(process.execPath, [dist], {
    cwd: here,
    env: {
      ...process.env,
      OPENBOT_PORT: String(PORT), OPENBOT_HOST: "127.0.0.1", OPENBOT_DATA_DIR: dataDir,
      OPENBOT_SSRF_ALLOW_HOSTS: `127.0.0.1:${fixture!.port}/profile-test`,
      ...extraEnv,
    },
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  server.stderr?.on("data", (d: Buffer) => process.env.UI_VERBOSE && console.error(String(d)));
  const up = await waitFor(async () => {
    try {
      return (await fetch(`${BASE}/api/health`)).ok;
    } catch {
      return false;
    }
  }, 20_000, "server boot");
  if (!up) {
    console.error("server failed to boot within 20s");
    process.exit(2);
  }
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

// ---------------------------------------------------------------- browser

interface Session { ctx: BrowserContext; page: Page; problems: () => string[]; hits: (pathPart: string) => number }

/** A fresh profile per scenario: nothing cached, nothing remembered from the one before. */
async function session(browser: Browser, opts: { token?: string; viewport?: { width: number; height: number } } = {}): Promise<Session> {
  const ctx = await browser.newContext({ viewport: opts.viewport ?? { width: 1360, height: 900 }, locale: "ko-KR" });
  const page = await ctx.newPage();
  const problems: string[] = [];
  const requests: string[] = [];
  page.on("console", (m) => { if (m.type() === "error") problems.push(`console: ${m.text().slice(0, 160)}`); });
  page.on("pageerror", (e) => problems.push(`page: ${String(e).slice(0, 160)}`));
  page.on("response", (r) => { if (r.status() >= 400) problems.push(`http ${r.status()} ${new URL(r.url()).pathname}`); });
  page.on("request", (r) => { if (r.url().includes("/api/")) requests.push(new URL(r.url()).pathname); });
  if (opts.token) await page.addInitScript((token) => { localStorage.setItem("openbotToken", token); localStorage.setItem("openbotWizardDone", "1"); }, opts.token);
  return { ctx, page, problems: () => problems, hits: (part) => requests.filter((p) => p.includes(part)).length };
}

async function openApp(page: Page, url = BASE): Promise<void> {
  await page.goto(url, { waitUntil: "domcontentloaded", timeout: 20_000 });
  await page.locator(".wizard, .sidebar, input[name=token]").first().waitFor({ timeout: 60_000 });
  await sleep(400);
}

const sideLabels = (page: Page) => page.evaluate(() => [...document.querySelectorAll<HTMLElement>(".side-item")].map((e) => e.innerText.replace(/\s+/g, " ").trim()));
/** Opens a sidebar entry by its visible text, opening the settings group first when needed. */
async function openSide(page: Page, label: string): Promise<boolean> {
  const has = async () => (await sideLabels(page)).includes(label);
  if (!(await has()) && (await page.locator(".side-group-toggle").count())) {
    await page.locator(".side-group-toggle").first().click();
    await sleep(300);
  }
  const clicked = await page.evaluate((l) => {
    const el = [...document.querySelectorAll<HTMLElement>(".side-item")].find((e) => e.innerText.replace(/\s+/g, " ").trim() === l);
    if (!el) return false;
    el.click();
    return true;
  }, label);
  if (clicked) await sleep(700);
  return clicked;
}

const title = (page: Page) => page.locator(".chat-title").innerText().then((t) => t.replace(/\s+/g, " ")).catch(() => "");

try {
  fixture = await startFixtures();
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "openbot-ui-"));
  await startServer();
  const browser = await chromium.launch();

  // ------------------------------------------------------------ first run, with nothing on the instance
  {
    const s = await session(browser);
    const { page } = s;
    await openApp(page);
    const bots = ((await api("/api/bootstrap")).body as { bots: unknown[] }).bots.length;
    const wizard = await page.locator(".wizard").count();
    record("first run with no bot: the wizard opens over an empty instance", bots === 0 && wizard === 1, `bots=${bots} wizard=${wizard}`);

    // Keyboard focus used to leave the dialog after its last button and land on the app behind it,
    // blurred but live: "+ 새 봇", the settings, the gallery's own cards (measured by tabbing through).
    const stops: string[] = [];
    for (let i = 0; i < 14; i++) {
      await page.keyboard.press("Tab");
      stops.push(await page.evaluate(() => {
        const el = document.activeElement;
        if (!el || el === document.body) return "browser";
        return el.closest(".wizard") ? "wizard" : `behind:${(el.className || el.tagName).toString().slice(0, 24)}`;
      }));
    }
    const inWizard = stops.filter((stop) => stop === "wizard").length;
    const behind = [...new Set(stops.filter((stop) => stop.startsWith("behind")))];
    record("keyboard focus stays in the open wizard, never on the app behind it", inWizard >= 7 && behind.length === 0,
      `${inWizard} of ${stops.length} stops in the wizard; outside it: ${behind.join(", ") || "only the browser's own chrome"}`);
    const modal = await page.locator(".wizard").getAttribute("aria-modal");
    record("the wizard says it is a dialog that blocks the page behind it", (await page.locator(".wizard").getAttribute("role")) === "dialog" && modal === "true", `role=${await page.locator(".wizard").getAttribute("role")} aria-modal=${modal}`);

    await page.locator(".wizard button", { hasText: "건너뛰고 먼저 설정 보기" }).click();
    await sleep(800);
    const h2 = ((await page.locator("main h2").first().innerText().catch(() => "")) ?? "").replace(/\s+/g, " ");
    record("the wizard can be skipped straight to the model settings", (await page.locator(".wizard").count()) === 0 && /모델 자격증명/.test(h2), `wizard gone=${(await page.locator(".wizard").count()) === 0} h2="${h2}"`);

    // The page that landed on was a dead end: the next step was a button in another column.
    const hint = await page.locator(".next-step button", { hasText: "봇 만들기" }).count();
    await page.locator(".next-step button", { hasText: "봇 만들기" }).click();
    await sleep(900);
    const cards = await page.locator(".welcome-card").count();
    const blankForm = await page.locator(".welcome-blank input").count();
    record("the settings page, with no bot yet, points to the page that makes one — which offers every template and a blank bot", hint === 1 && cards === 5 && blankForm === 1, `hint=${hint} templates=${cards} blank form=${blankForm}`);

    // the app's own start page for an empty instance, on a visit that skipped the wizard earlier
    const fresh = await session(browser);
    await fresh.page.addInitScript(() => localStorage.setItem("openbotWizardDone", "1"));
    await openApp(fresh.page);
    const toSettings = await fresh.page.locator(".welcome .link-btn", { hasText: "설정에서 모델 연결하기" }).count();
    record("with no bot yet, the app opens on the page that makes one (it used to open on the channel form)", (await fresh.page.locator(".welcome").count()) === 1 && toSettings === 1, `welcome page=${await fresh.page.locator(".welcome").count()} link to the model settings=${toSettings}`);
    // Pages that need a bot used to show their form with nothing to fill it with, and no word
    // about what to do first (first-run audit on an empty instance).
    const deadEnds: string[] = [];
    for (const label of ["+ 채널 만들기", "📋 작업 보드", "⏰ 루틴"]) {
      if (!(await openSide(fresh.page, label))) { deadEnds.push(`${label}: not in the sidebar`); continue; }
      const forward = fresh.page.locator(".next-step button", { hasText: "봇 만들기" });
      if ((await forward.count()) !== 1) { deadEnds.push(`${label}: no way forward`); continue; }
      await forward.click();
      await sleep(600);
      if (!(await fresh.page.locator(".welcome").count())) deadEnds.push(`${label}: the button does not open the bot page`);
    }
    record("a page that needs a bot says so and leads to the page that makes one", deadEnds.length === 0, deadEnds.length ? deadEnds.join("; ") : "채널·작업 보드·루틴 → \"봇 만들기 →\" → the bot page");
    await fresh.ctx.close();

    await page.locator(".welcome-card", { hasText: "개인 비서 봇" }).click();
    const opened = await waitFor(async () => (await page.locator(".chat-page").count()) === 1, 15_000, "template card opens the conversation");
    const fromTemplate = ((await api("/api/bootstrap")).body as { bots: { name: string; policy_preset: string | null }[] }).bots.find((b) => b.name === "개인 비서 봇");
    record("a template card makes the bot, with the template's policy, and opens its conversation", opened && fromTemplate?.policy_preset === "safe", `chat opened=${opened} bot policy=${fromTemplate?.policy_preset ?? "(no bot)"}`);

    await page.locator(".side-item.new-bot").click();
    await page.locator(".sidebar input[placeholder='이름']").fill("문지기");
    await page.locator(".sidebar button.btn.primary", { hasText: "만들기" }).click();
    // a conversation is already open (the template bot's), so the wait is on this bot's name in it
    const keeperOpened = await waitFor(async () => /문지기/.test(await title(page)), 15_000, "문지기's conversation opens");
    const chatTitle = await title(page);
    const listed = (await sideLabels(page)).some((l) => l.includes("문지기"));
    record("\"+ 새 봇\" creates a bot in the sidebar form and opens its conversation", keeperOpened && listed, `opened=${keeperOpened} title="${chatTitle}" listed=${listed}`);

    // a local tool only: the mock model saves a memory for "기억해"
    const now = (await api("/api/bootstrap")).body as { bots: { id: string; name: string }[]; conversations: { id: string; kind: string; bot_id: string; title: string | null }[] };
    const keeper = now.bots.find((b) => b.name === "문지기")!;
    const conv = now.conversations.find((c) => c.kind === "dm" && c.bot_id === keeper.id)!;
    const replies = page.locator(".msg.assistant .bubble.md");
    const composer = page.locator("textarea[placeholder^='메시지 입력']").first();
    await composer.fill("기억해: 문지기가 처음 인사했습니다");
    await composer.press("Enter");
    const answered = await waitFor(async () => (await replies.count()) >= 1 && idle(conv.id), 30_000, "first answer");
    await sleep(600);
    const toolName = await page.locator(".tool-card .tool-head").first().innerText().catch(() => "");
    record("a message is answered and its tool call is drawn as a card", answered && /memory\.save/.test(toolName) && (await page.locator(".msg.failure").count()) === 0, `answered=${answered} tool="${toolName.replace(/\s+/g, " ").trim()}"`);

    const up = page.locator(".feedback-row button[title='좋아요']").last();
    await up.click();
    await sleep(700);
    const pressed = await up.getAttribute("aria-pressed");
    await up.click();
    await sleep(700);
    const released = await up.getAttribute("aria-pressed");
    record("feedback: 👍 shows its state and a second click takes it back", pressed === "true" && released === "false", `after click=${pressed} after second click=${released}`);

    // A turn used to refetch the whole instance on every message and queue event — 5–6 bootstrap
    // round trips per answer (measured). What a turn changes now travels with its own events.
    const before = { boot: s.hits("/api/bootstrap"), approvals: s.hits("/api/approvals") };
    await composer.fill("기억해: 문지기가 두 번째 인사했습니다");
    await composer.press("Enter");
    const second = await waitFor(async () => (await replies.count()) >= 2 && idle(conv.id), 30_000, "second answer");
    await sleep(800);
    record("an answered turn does not refetch the whole instance state", second && s.hits("/api/bootstrap") - before.boot <= 1 && s.hits("/api/approvals") - before.approvals === 0, `bootstrap=${s.hits("/api/bootstrap") - before.boot} approvals=${s.hits("/api/approvals") - before.approvals} answers=${await replies.count()}`);
    record("first-run screens: no console, page or HTTP errors", s.problems().length === 0, JSON.stringify(s.problems().slice(0, 3)));
    await s.ctx.close();
  }

  // ------------------------------------------------------------ markdown, GFM and Generative UI cards
  {
    const boot = (await api("/api/bootstrap")).body as { bots: { id: string; name: string }[]; conversations: { id: string; kind: string; bot_id: string }[] };
    const bot = boot.bots[0];
    const conv = boot.conversations.find((c) => c.kind === "dm" && c.bot_id === bot.id)!;
    const spec = JSON.parse(fs.readFileSync(path.join(here, "..", "tools", "genui-spec.json"), "utf8")) as { examples: string[] };
    const base = ["**굵은 글씨**와 *기울임*, `인라인 코드`.", "", "- 항목 하나", "", "| 언어 | 사용자 |", "|---|---|", "| Python | 15.7 |", "", "```python", "print(\"안녕\")", "```", "", "[예시 링크](https://example.com)"].join("\n");
    const gfm = ["~~취소선~~이랑 ~물결~은 다릅니다.", "", "- [ ] 할 일", "- [x] 끝난 일", "", "www.example.com 자동 링크[^1]", "", "[나쁜 링크](javascript:alert(1))", "", "[^1]: 각주 내용."].join("\n");
    const db = new DatabaseSync(path.join(dataDir, "openbot.db"));
    const insert = db.prepare("INSERT INTO messages (id, conversation_id, bot_id, role, content, tool_name, tool_result, created_at) VALUES (?,?,?,?,?,?,?,?)");
    insert.run("ui-md-base", conv.id, bot.id, "assistant", base, null, null, Date.now() + 1000);
    insert.run("ui-md-gfm", conv.id, bot.id, "assistant", gfm, null, null, Date.now() + 2000);
    spec.examples.forEach((code, i) => insert.run(`ui-genui-${i}`, conv.id, bot.id, "tool", "", "ui.render", JSON.stringify({ rendered: true, lang: "openui", code }), Date.now() + 3000 + i));
    db.close();

    const s = await session(browser);
    const { page } = s;
    await openApp(page);
    await page.locator(".side-item", { hasText: bot.name }).last().click();
    const baseBubble = page.locator(".msg.assistant .bubble.md", { hasText: "굵은 글씨" }).first();
    await baseBubble.locator(".msg-md strong").waitFor({ timeout: 30_000 });
    await sleep(2500);
    const b = await baseBubble.evaluate((el) => {
      const root = el as HTMLElement;
      const pre = el.querySelector("pre");
      return {
        strong: el.querySelectorAll(".msg-md strong").length, em: el.querySelectorAll(".msg-md em").length, li: el.querySelectorAll(".msg-md ul li").length,
        rows: el.querySelectorAll(".msg-md table tr").length, pre: el.querySelectorAll(".msg-md pre").length, lang: el.querySelector(".msg-md pre code")?.className ?? "",
        link: (el.querySelector(".msg-md a[href='https://example.com']") as HTMLAnchorElement | null)?.target ?? "", inline: [...el.querySelectorAll(".msg-md code")].filter((c) => !c.closest("pre")).length,
        literal: (root.innerText.match(/\*\*|```/g) ?? []).length, preBg: pre ? getComputedStyle(pre).backgroundColor : "",
      };
    });
    record("markdown renders as formatting: bold, italic, list, table, code block, inline code, link", b.strong === 1 && b.em === 1 && b.li === 1 && b.rows === 2 && b.pre === 1 && /python/.test(b.lang) && b.link === "_blank" && b.inline === 1 && b.literal === 0, JSON.stringify(b));
    const gfmBubble = page.locator(".msg.assistant .bubble.md", { hasText: "취소선" }).first();
    const g = await gfmBubble.evaluate((el) => {
      const root = el as HTMLElement;
      const item = el.querySelector("li.task-list-item");
      const input = item?.querySelector("input") ?? null;
      const box = input?.getBoundingClientRect();
      const range = document.createRange();
      if (item) range.selectNodeContents(item);
      const text = [...range.getClientRects()].at(-1);
      return {
        del: el.querySelectorAll("del").length, tilde: root.innerText.includes("~물결~"), boxes: el.querySelectorAll("input[type=checkbox]").length,
        sameLine: Boolean(box && text) && Math.abs(box!.top - text!.top) < 8, boxWidth: Math.round(box?.width ?? 0), boxPadding: input ? getComputedStyle(input).padding : "",
        auto: el.querySelector(".msg-md a[href='http://www.example.com']") !== null,
        badHref: [...el.querySelectorAll("a")].filter((a) => /^javascript:/i.test(a.getAttribute("href") ?? "")).length,
        footnote: root.innerText.includes("각주 내용"), heading: (el.querySelector("section[data-footnotes] h2") as HTMLElement | null)?.innerText ?? "",
      };
    });
    record("GFM renders: strikethrough (one tilde untouched), task list with its own-size checkbox beside the text, autolink, footnote in Korean", g.del === 1 && g.tilde && g.boxes === 2 && g.sameLine && g.boxWidth <= 16 && g.boxPadding === "0px" && g.auto && g.footnote && g.heading === "각주", JSON.stringify(g));
    record("a javascript: link in an answer never becomes a link", g.badHref === 0, `javascript: anchors=${g.badHref}`);
    await page.locator(".genui-wrapper").first().waitFor({ timeout: 30_000 });
    await sleep(4000);
    const cards = await page.evaluate(() => [...document.querySelectorAll(".genui-wrapper")].map((w) => ({ w: Math.round(w.getBoundingClientRect().width), h: Math.round(w.getBoundingClientRect().height), rows: w.querySelectorAll("table tr").length, svg: w.querySelectorAll("svg").length })));
    record("Generative UI cards render from the generated examples: table, bar chart, line chart + callout", cards.length === 3 && cards[0].rows >= 6 && cards[1].svg >= 1 && cards[2].svg >= 1 && cards.every((c) => c.w >= 700 && c.h > 200), JSON.stringify(cards));
    record("markdown and cards: no console or page errors", s.problems().length === 0, JSON.stringify(s.problems().slice(0, 3)));
    await s.ctx.close();
  }

  // ------------------------------------------------------------ every sidebar page opens
  {
    const s = await session(browser);
    const { page } = s;
    await openApp(page);
    await page.locator(".side-group-toggle").first().click();
    await sleep(400);
    const labels = (await sideLabels(page)).filter((l) => l && !l.includes("⌘K") && !l.includes("새 봇"));
    const rows: string[] = [];
    let allOk = true;
    for (const label of labels) {
      const before = s.problems().length;
      const opened = await openSide(page, label);
      const info = await page.evaluate(() => { const m = document.querySelector("main"); return { h2: (m?.querySelector("h2")?.innerText ?? "").replace(/\s+/g, " ").slice(0, 20), len: (m?.innerText ?? "").trim().length, chat: Boolean(m?.querySelector(".chat-page")) }; });
      const ok = Boolean(opened && (info.h2 || info.chat) && (info.len > 0 || info.chat) && s.problems().length === before);
      allOk = allOk && ok;
      rows.push(`${ok ? "" : "✗ "}${label}→${info.chat ? "chat" : info.h2}`);
    }
    record(`every sidebar entry opens a page with content and no errors (${labels.length})`, labels.length >= 10 && allOk, rows.join(", "));
    await s.ctx.close();
  }

  // ------------------------------------------------------------ the app opens where the user left off
  {
    // nothing remembered yet: the first bot's conversation (it used to be the empty channel form)
    const s = await session(browser);
    await openApp(s.page);
    const first = (await s.page.locator(".chat-page").count()) === 1 && /개인 비서 봇/.test(await title(s.page));
    await s.ctx.close();
    // a remembered conversation is opened again — and returned to after the app is reloaded on another page
    const state = (await api("/api/bootstrap")).body as { bots: { id: string; name: string }[]; conversations: { id: string; kind: string; bot_id: string }[] };
    const keeperId = state.bots.find((b) => b.name === "문지기")!.id;
    const remembered = state.conversations.find((c) => c.kind === "dm" && c.bot_id === keeperId)!.id;
    const t = await session(browser);
    await t.page.addInitScript((id) => localStorage.setItem("openbotLastChat", id), remembered);
    await openApp(t.page);
    const landed = /문지기/.test(await title(t.page));
    await openSide(t.page, "📊 대시보드");
    await t.page.reload({ waitUntil: "domcontentloaded" });
    await t.page.locator(".chat-page, main h2").first().waitFor({ timeout: 15_000 });
    await sleep(600);
    const back = (await t.page.locator(".chat-page").count()) === 1 && /문지기/.test(await title(t.page));
    record("the app opens in the conversation it was last in, else the first bot's — and returns to it after a reload elsewhere", first && landed && back, `nothing remembered → first bot=${first} remembered=${landed} after reload on the dashboard=${back}`);
    await t.ctx.close();
  }

  // ------------------------------------------------------------ task board: "실행" and "대화"
  {
    const boot = (await api("/api/bootstrap")).body as { bots: { id: string; name: string }[] };
    const bot = boot.bots.find((b) => b.name === "문지기")!;
    const task = await api("/api/tasks", { method: "POST", body: JSON.stringify({ title: "UI 게이트 작업", detail: "보드 버튼 검사", assigneeBotId: bot.id }) });
    const s = await session(browser);
    const { page } = s;
    await openApp(page);
    await openSide(page, "📋 작업 보드");
    await page.locator(".task-card button", { hasText: "실행" }).first().click();
    const ran = await waitFor(async () => (await page.locator(".chat-page").count()) === 1, 10_000, "실행 opens the chat");
    const linked = async () => ((await api("/api/tasks")).body as { id: string; conversation_id: string | null }[]).find((t) => t.id === task.body.id)?.conversation_id ?? "";
    await waitFor(async () => Boolean(await linked()), 10_000, "task linked to its conversation");
    await waitFor(async () => idle(await linked()), 30_000, "task run");
    await openSide(page, "📋 작업 보드");
    const hasChatButton = await waitFor(async () => (await page.locator(".task-card button", { hasText: "대화" }).count()) === 1, 10_000, "대화 button");
    await page.locator(".task-card button", { hasText: "대화" }).first().click();
    await sleep(800);
    const opened = (await page.locator(".chat-page").count()) === 1 && /문지기/.test(await title(page));
    record("task board: \"실행\" starts the task in a conversation and \"대화\" opens that conversation", task.status === 201 && ran && hasChatButton && opened, `created=${task.status} 실행→chat=${ran} 대화 button=${hasChatButton} opens it=${opened}`);
    await s.ctx.close();
  }

  // ------------------------------------------------------------ a data file for the bot to work on
  {
    // The data analyst and its kin only work on files in the workspace, and until now the only
    // way to put one there was to place it on the server by hand.
    const csv = { name: "gate-sales.csv", mimeType: "text/csv", buffer: Buffer.from("month,revenue\nJan,120\n") };
    const s = await session(browser);
    const { page } = s;
    await openApp(page);
    await openSide(page, "📁 파일 · 지식");
    await page.locator(".files-tabs .btn", { hasText: "워크스페이스" }).click();
    await sleep(800);
    await page.locator(".files-list input[type=file]").setInputFiles(csv);
    const listed = await waitFor(async () => (await page.locator(".file-row", { hasText: "gate-sales.csv" }).count()) === 1, 10_000, "uploaded file listed");
    const forward = await page.locator(".chip", { hasText: "분석시키기" }).count();
    // the same name again is not replaced without asking
    await page.locator(".files-list input[type=file]").setInputFiles({ ...csv, buffer: Buffer.from("month,revenue\nFeb,135\n") });
    const asked = await waitFor(async () => (await page.locator(".files-list [role=alert]").count()) === 1, 10_000, "asks before replacing");
    await page.locator(".files-list button", { hasText: "덮어쓰기" }).click();
    const replaced = await waitFor(async () => (await api("/api/files/content?scope=workspace&path=gate-sales.csv")).body.content === "month,revenue\nFeb,135\n", 10_000, "content replaced");
    await page.locator(".chip", { hasText: "분석시키기" }).first().click();
    await page.locator(".chat-page").waitFor({ timeout: 10_000 });
    await sleep(1000);
    const draft = await page.locator("textarea[placeholder^='메시지 입력']").first().inputValue();
    record("a data file uploaded on the Files page lands in the workspace, is not replaced without asking, and the page hands over to the bot", listed && forward >= 1 && asked && replaced && /gate-sales\.csv/.test(draft), `listed=${listed} ways to a bot=${forward} asks before replacing=${asked} replaced=${replaced} draft="${draft}"`);
    // the 409 that does the asking is the browser's own console line, not a fault of the page
    const faults = s.problems().filter((p) => !/\b409\b/.test(p));
    record("uploading: no console, page or HTTP errors beyond that expected conflict", faults.length === 0, JSON.stringify(faults.slice(0, 3)));
    await s.ctx.close();
  }

  // ------------------------------------------------------------ a failed job says why
  {
    // a port nothing listens on, as when the model server is not running
    const dead = await freePort();
    const provider = await api("/api/providers", { method: "POST", body: JSON.stringify({ name: "ui-unreachable", kind: "openai-compatible", baseUrl: `http://127.0.0.1:${dead}/v1`, apiKey: "x", model: "none" }) });
    const bot = await api("/api/bots", { method: "POST", body: JSON.stringify({ name: "고장봇", emoji: "💥", providerId: provider.body.id }) });
    const s = await session(browser);
    const { page } = s;
    await openApp(page);
    await page.locator(".side-item", { hasText: "고장봇" }).last().click();
    await page.locator("textarea[placeholder^='메시지 입력']").first().fill("안녕");
    await page.locator("textarea[placeholder^='메시지 입력']").first().press("Enter");
    const failure = page.locator(".msg.failure");
    const shown = await waitFor(async () => (await failure.count()) === 1, 45_000, "failure block");
    const text = shown ? ((await failure.locator(".small").first().innerText().catch(() => "")) ?? "").trim() : "";
    const toSettings = (await failure.locator("button", { hasText: "모델 설정으로" }).count()) === 1;
    // the reason has to tell a person something: the first version of this check passed on "fetch failed"
    record("a job that fails shows a reason a person can act on, with a way to the model settings", shown && /연결하지 못했습니다/.test(text) && toSettings, `shown=${shown} reason="${text.slice(0, 80)}" link to settings=${toSettings}`);
    await s.ctx.close();
    await api(`/api/bots/${bot.body.id}`, { method: "DELETE" });
    await api(`/api/providers/${provider.body.id}`, { method: "DELETE" });
  }

  // ------------------------------------------------------------ bot actions that had an endpoint and no screen
  {
    const s = await session(browser);
    const { page } = s;
    await openApp(page);
    const botList = () => page.evaluate(() => {
      const section = [...document.querySelectorAll<HTMLElement>(".side-title")].find((t) => t.innerText.trim() === "봇")?.parentElement;
      return [...(section?.querySelectorAll<HTMLElement>(":scope > button.side-item") ?? [])]
        .map((b) => ({ name: b.querySelector<HTMLElement>(".side-name")?.innerText.trim() ?? "", pinned: Boolean(b.querySelector('[title="고정됨"]')) }))
        .filter((x) => x.name && !x.name.includes("새 봇"));
    });
    const edit = async () => { await page.locator('button[title="봇 편집"]').first().click(); await page.locator(".modal").waitFor({ timeout: 10_000 }); await sleep(500); };
    await page.locator(".sidebar .side-item", { hasText: "문지기" }).first().click();
    await sleep(600);
    await edit();
    await page.locator(".modal button", { hasText: "목록 위에 고정" }).click();
    const onTop = await waitFor(async () => { const l = await botList(); return l[0]?.name === "문지기" && l[0].pinned; }, 5000, "pinned bot first");
    const afterPin = await botList();
    await page.locator(".modal button", { hasText: "복제하기" }).click();
    const copyOpened = await waitFor(async () => /문지기 \(사본\)/.test(await title(page)), 10_000, "the copy's conversation opens");
    const copies = ((await api("/api/bootstrap")).body as { bots: { name: string }[] }).bots.filter((b) => b.name === "문지기 (사본)").length;
    await edit();
    await page.locator(".modal button", { hasText: "목록에서 숨기기" }).click();
    const hiddenGone = await waitFor(async () => !(await botList()).some((x) => x.name.includes("(사본)")), 5000, "hidden bot leaves the list");
    const row = (await page.locator(".hidden-bots").innerText().catch(() => "")).replace(/\s+/g, " ");
    await page.locator(".modal button", { hasText: "취소" }).click().catch(() => undefined);
    await page.locator(".hidden-bots > button").click();
    await sleep(400);
    await page.locator(".hidden-bots button", { hasText: "표시" }).click();
    const back = await waitFor(async () => (await botList()).some((x) => x.name.includes("(사본)")), 5000, "unhidden bot returns");
    record("pin, duplicate and hide do what they say — and a hidden bot can be brought back",
      onTop && copyOpened && copies === 1 && hiddenGone && /숨긴 봇 1개/.test(row) && back,
      `after pin: ${afterPin.map((x) => x.name + (x.pinned ? "📌" : "")).join(", ")} | the copy's conversation opens=${copyOpened} | hidden leaves the list=${hiddenGone}, row "${row}" | back=${back}`);

    // The cap, on a bot that runs the fixture model (it reports 15 tokens a call). Two plain
    // turns: a message that makes the model call a tool would wait for an approval here.
    const provider = await api("/api/providers", { method: "POST", body: JSON.stringify({ name: "ui-fixture", kind: "openai-compatible", baseUrl: `http://127.0.0.1:${fixture!.port}/v1`, apiKey: "fixture-key", model: "ui-fixture" }) });
    const spender = await api("/api/bots", { method: "POST", body: JSON.stringify({ name: "지출봇", emoji: "💸", providerId: provider.body.id }) });
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.locator(".sidebar").waitFor();
    await sleep(700);
    await page.locator(".sidebar .side-item", { hasText: "지출봇" }).first().click();
    await sleep(600);
    const box = page.locator("textarea[placeholder^='메시지 입력']").first();
    for (const hello of ["안녕", "안녕하세요"]) {
      await box.fill(hello);
      await box.press("Enter");
      await waitFor(() => idle(spender.body.conversationId), 30_000, "an answer");
      await sleep(600);
    }
    await edit();
    const used = (await page.locator(".modal").innerText()).match(/지난 30일 사용 ([\d,]+)/)?.[1];
    await page.locator(".modal input[type=checkbox]").check();
    await page.locator(".modal input[type=number]").fill("20");
    await page.locator(".modal .btn.primary", { hasText: "저장" }).click();
    await waitFor(async () => (await page.locator(".modal").count()) === 0, 5000, "saved");
    await box.fill("또 안녕");
    await box.press("Enter");
    const failure = page.locator(".msg.failure");
    const stopped = await waitFor(async () => (await failure.count()) === 1, 30_000, "stopped by the cap");
    const said = stopped ? (await failure.innerText()).replace(/\s+/g, " ") : "";
    record("the monthly cap shows what was used, is set from the bot's edit window, and a bot over it says so in words", used === "30" && stopped && /다 썼습니다 \(30\)/.test(said) && /\(20\)/.test(said), `used after two turns=${used} | stopped=${stopped} | "${said.slice(0, 100)}"`);
    record("bot actions: no console, page or HTTP errors", s.problems().length === 0, JSON.stringify(s.problems().slice(0, 3)));
    await s.ctx.close();
    await api(`/api/bots/${spender.body.id}`, { method: "DELETE" });
    await api(`/api/providers/${provider.body.id}`, { method: "DELETE" });
  }

  // ------------------------------------------------------------ the conversation itself: a channel's settings, its removal, clearing a direct one
  {
    const s = await session(browser);
    const { page } = s;
    await openApp(page);
    const channelNames = () => page.evaluate(() => {
      const title = [...document.querySelectorAll<HTMLElement>(".side-title")].find((t) => t.innerText.trim() === "채널");
      return [...(title?.parentElement?.querySelectorAll<HTMLElement>(":scope > button.side-item .side-name") ?? [])].map((e) => e.innerText.trim());
    });
    type State = { conversations: { id: string; kind: string; title: string | null; responder_mode?: string }[] };
    const state = async () => (await api("/api/bootstrap")).body as State;
    await openSide(page, "+ 채널 만들기");
    await page.locator("main input").first().fill("오피스");
    await page.locator(".chip", { hasText: "문지기" }).first().click();
    await page.locator(".chip", { hasText: "개인 비서 봇" }).click();
    await page.locator("main button.btn.primary", { hasText: "채널 만들기" }).click();
    const opened = await waitFor(async () => /# 오피스/.test(await title(page)), 10_000, "the new channel opens");
    const id = (await state()).conversations.find((c) => c.kind === "channel" && c.title === "오피스")?.id ?? "";
    await page.locator('button[title="채널 메뉴"]').click();
    await page.locator(".conv-menu button", { hasText: "채널 설정" }).click();
    await page.locator(".modal input").first().fill("배포팀");
    await page.locator(".modal label", { hasText: "첫 번째 봇만" }).locator("input[type=radio]").check();
    await page.locator(".modal .btn.primary", { hasText: "저장" }).click();
    await waitFor(async () => (await page.locator(".modal [role=status]").count()) === 1, 5000, "saved");
    const stored = (await state()).conversations.find((c) => c.id === id);
    await page.locator(".modal .btn", { hasText: "닫기" }).click();
    await sleep(700);
    const renamed = /# 배포팀/.test(await title(page)) && (await channelNames()).includes("배포팀");
    await page.locator('button[title="채널 메뉴"]').click();
    await page.locator(".conv-menu button", { hasText: "채널 삭제" }).click();
    await page.locator(".conv-menu button", { hasText: "삭제" }).click();
    const gone = await waitFor(async () => !(await channelNames()).includes("배포팀"), 5000, "the channel leaves the list");
    await sleep(600);
    const removed = !(await state()).conversations.some((c) => c.id === id);
    const movedOn = (await page.locator(".chat-page").count()) === 1 && !/#/.test(await title(page));
    record("from its own header a channel gets a name and a way of deciding who answers, and can be removed", opened && stored?.title === "배포팀" && stored?.responder_mode === "lead" && renamed && gone && removed && movedOn,
      `opens=${opened} | stored ${stored?.title}, ${stored?.responder_mode} | title and list show the new name=${renamed} | leaves the list=${gone}, gone from the server=${removed} | the app moves to a bot's conversation=${movedOn}`);
    // a direct conversation is emptied from the same place and keeps the bot in the list
    await page.locator(".sidebar .side-item", { hasText: "개인 비서 봇" }).first().click();
    await sleep(800);
    const had = await page.locator(".msg").count();
    await page.locator('button[title="대화 메뉴"]').click();
    await page.locator(".conv-menu button", { hasText: "기록 지우기" }).click();
    await page.locator(".conv-menu button", { hasText: "지우기" }).click();
    const emptied = await waitFor(async () => (await page.locator(".msg").count()) === 0, 5000, "messages gone");
    await sleep(500);
    const kept = (await page.locator(".sidebar .side-item", { hasText: "개인 비서 봇" }).count()) >= 1 && /개인 비서 봇/.test(await title(page));
    record("a direct conversation can be emptied from its header, and the bot stays in the list", had > 0 && emptied && kept, `messages before=${had}, after=${await page.locator(".msg").count()} | bot still listed and open=${kept}`);
    record("channel settings, removal and clearing: no console, page or HTTP errors", s.problems().length === 0, JSON.stringify(s.problems().slice(0, 3)));
    await s.ctx.close();
  }

  // ------------------------------------------------------------ one tool's policy, set by hand
  {
    const s = await session(browser);
    const { page } = s;
    await openApp(page);
    await openSide(page, "🔒 승인");
    await page.locator(".tool-policy > summary").click();
    await page.locator(".tool-policy > input").fill("search.web");
    const row = page.locator(".tool-policy-table tbody tr", { has: page.locator("code", { hasText: /^search\.web$/ }) });
    const text = async () => (await row.innerText()).replace(/\s+/g, " ");
    const stored = async (tool: string) => ((await api("/api/tool-policies")).body as { tool: string; mode: string; explicit: number }[]).find((r) => r.tool === tool);
    const before = await text();
    await row.locator("select").selectOption("ask");
    const nowAsks = await waitFor(async () => /승인 필요\s*조정됨/.test(await text()), 5000, "the tool asks now");
    const after = await text();
    const summary = (await page.locator(".tool-policy > summary").innerText()).trim();
    const said = (await page.locator(".card [role=status]").first().innerText().catch(() => "")).replace(/\s+/g, " ");
    const kept = await stored("search.web");
    await row.locator("select").selectOption("preset");
    const back = await waitFor(async () => !/조정됨/.test(await text()), 5000, "back to the preset");
    const restored = await stored("search.web");
    record("one tool's policy can be set by hand from the 승인 Inbox, and set back", /자동 허용/.test(before) && nowAsks && /1개 조정됨/.test(summary) && /봇별 정책보다 우선/.test(said) && kept?.explicit === 1 && kept.mode === "ask" && back && restored?.explicit === 0 && restored.mode === "allow",
      `before: "${before}" | after: "${after}" (${summary}) | stored explicit=${kept?.explicit}/${kept?.mode} | back: explicit=${restored?.explicit}/${restored?.mode}`);
    // allowing a tool that asks is the one change that needs a yes; the dialog is dismissed here
    await page.locator(".tool-policy > input").fill("terminal.exec");
    const terminal = page.locator(".tool-policy-table tbody tr", { has: page.locator("code", { hasText: /^terminal\.exec$/ }) });
    await terminal.locator("select").selectOption("allow");
    await sleep(700);
    const shown = await terminal.locator("select").inputValue();
    const terminalRow = await stored("terminal.exec");
    record("allowing a tool that asks, by hand, needs the confirmation", shown === "preset" && terminalRow?.explicit === 0 && terminalRow.mode === "ask",
      `select shows "${shown}" | stored explicit=${terminalRow?.explicit}/${terminalRow?.mode}`);
    record("per-tool policy: no console, page or HTTP errors", s.problems().length === 0, JSON.stringify(s.problems().slice(0, 3)));
    await s.ctx.close();
  }

  // ------------------------------------------------------------ the team as a file: save it, look at it, bring it back
  {
    const s = await session(browser);
    const { page } = s;
    await openApp(page);
    const count = async () => (await api("/api/bootstrap")).body as { bots: unknown[]; conversations: { kind: string }[] };
    const before = await count();
    const sidebarBots = () => page.evaluate(() => {
      const title = [...document.querySelectorAll<HTMLElement>(".side-title")].find((t) => t.innerText.trim() === "봇");
      return [...(title?.parentElement?.querySelectorAll<HTMLElement>(":scope > button.side-item .side-name") ?? [])].filter((e) => !e.innerText.includes("새 봇")).length;
    });
    const listedBefore = await sidebarBots();
    await openSide(page, "⚙️ 설정");
    const heading = page.locator("h2", { hasText: "팀 내보내기·가져오기" });
    await heading.scrollIntoViewIfNeeded();
    const says = (await heading.locator("xpath=following-sibling::div[1]").innerText()).replace(/\s+/g, " ");
    const [download] = await Promise.all([page.waitForEvent("download", { timeout: 10_000 }), page.locator("button", { hasText: "파일로 저장" }).click()]);
    const file = await download.path();
    const markdown = file ? fs.readFileSync(file, "utf8") : "";
    const name = download.suggestedFilename();
    const box = page.locator(".card", { has: page.locator("h3", { hasText: "가져오기" }) }).locator("textarea");
    await box.fill(markdown);
    await page.locator("button", { hasText: "미리 보기" }).click();
    const looked = await waitFor(async () => (await page.locator('[role=status]', { hasText: "봇 " }).count()) === 1, 10_000, "the file is described");
    const described = (await page.locator('[role=status]', { hasText: "봇 " }).innerText()).replace(/\s+/g, " ");
    const warned = (await page.locator('[role=alert]', { hasText: "같은 이름의 봇이 이미 있습니다" }).count()) === 1;
    // nothing is made by looking
    const untouched = (await count()).bots.length === before.bots.length;
    await page.locator("button", { hasText: "가져오기" }).click();
    const done = await waitFor(async () => (await page.locator('[role=status]', { hasText: "가져왔습니다" }).count()) === 1, 10_000, "imported");
    await sleep(600);
    const after = await count();
    record("the team can be saved as a file from the settings page — it names the server's bots",
      says.includes(`봇 ${before.bots.length}`) && /^openbot-team-\d{4}-\d{2}-\d{2}\.md$/.test(name)
        && (markdown.match(/^## 🤖 /gm) ?? []).length === before.bots.length && !/sk-[A-Za-z0-9_-]{20,}/.test(markdown),
      `the page says "${says}" | file "${name}", ${(markdown.length / 1024).toFixed(1)} kB, ${((markdown.match(/^## 🤖 /gm) ?? []).length)} bots in it | no key in it=${!/sk-[A-Za-z0-9_-]{20,}/.test(markdown)}`);
    record("a pasted file is described before anything is made, and says which names are already taken",
      looked && new RegExp(`봇 ${before.bots.length}개`).test(described) && warned && untouched,
      `described="${described.slice(0, 110)}" | warning about existing names=${warned} | nothing made by looking=${untouched}`);
    record("bringing it in makes the team a second time, and the list shows it", done && after.bots.length === before.bots.length * 2 && (await sidebarBots()) === listedBefore * 2,
      `bots ${before.bots.length} → ${after.bots.length}, in the list ${listedBefore} → ${await sidebarBots()}`);
    record("team file: no console, page or HTTP errors", s.problems().length === 0, JSON.stringify(s.problems().slice(0, 3)));
    await s.ctx.close();
  }

  // ------------------------------------------------------------ `pnpm dev`: the page is served by Vite, which proxies to the server
  {
    // The server refuses requests from pages on other sites (see origin.ts). Its own page must
    // still get through when a proxy stands in between and rewrites the Host header — the first
    // version of that rule refused every write made through this proxy.
    const vitePort = await freePort();
    const web = path.join(here, "..", "..", "..", "web");
    const vite = spawn(path.join(web, "node_modules", ".bin", "vite"), ["--port", String(vitePort), "--strictPort", "--host", "127.0.0.1"], {
      cwd: web, env: { ...process.env, OPENBOT_DEV_API: BASE }, stdio: ["ignore", "pipe", "pipe"],
    });
    try {
      const up = await waitFor(async () => {
        try {
          return (await fetch(`http://127.0.0.1:${vitePort}/`)).ok;
        } catch {
          return false;
        }
      }, 30_000, "the Vite dev server");
      const s = await session(browser);
      const { page } = s;
      await openApp(page, `http://127.0.0.1:${vitePort}`);
      await sleep(1500);
      const connected = await page.locator(".ws-dot.on").count();
      await page.locator(".side-item.new-bot").click();
      await page.locator(".sidebar input[placeholder='이름']").fill("개발봇");
      await page.locator(".sidebar button.btn.primary", { hasText: "만들기" }).click();
      const opened = await waitFor(async () => /개발봇/.test(await title(page)), 15_000, "a bot made through the proxy");
      const box = page.locator("textarea[placeholder^='메시지 입력']").first();
      await box.fill("기억해: 프록시로 보낸 메시지");
      await box.press("Enter");
      const answered = await waitFor(async () => (await page.locator(".msg.assistant").count()) > 0, 60_000, "an answer through the proxy");
      await sleep(800);
      const refused = s.problems().filter((p) => /403/.test(p));
      record("`pnpm dev` keeps working: through the Vite proxy the page reaches its server, requests and socket alike", up && connected === 1 && opened && answered && refused.length === 0,
        `vite=${up} socket connected=${connected === 1} a bot made=${opened} answered=${answered} refused as cross-origin=${refused.length}${refused.length ? ` ${JSON.stringify(refused.slice(0, 2))}` : ""}`);
      await s.ctx.close();
    } finally {
      vite.kill("SIGKILL");
    }
  }

  // ------------------------------------------------------------ access token
  const TOKEN = "ui-gate-token";
  await stopServer();
  await startServer({ OPENBOT_AUTH_TOKEN: TOKEN });
  {
    const s = await session(browser);
    const { page } = s;
    await openApp(page);
    const form = await page.locator("input[name=token]").count();
    await page.locator("input[name=token]").fill("wrong-token");
    await page.locator("button", { hasText: "들어가기" }).click();
    const refused = await waitFor(async () => (await page.locator("p[role=alert]").count()) === 1, 10_000, "wrong token refused");
    const stillOutside = (await page.locator(".sidebar").count()) === 0;
    await page.locator("input[name=token]").fill(TOKEN);
    await page.locator("button", { hasText: "들어가기" }).click();
    const inside = await waitFor(async () => (await page.locator(".sidebar").count()) === 1, 10_000, "right token accepted");
    // what the refused attempts left behind — the 401s and the console lines the browser prints for them — stays before this mark
    const mark = s.problems().length;
    await openSide(page, "📁 파일 · 지식");
    await openSide(page, "📜 감사 로그");
    await sleep(800);
    const refusedRequests = s.problems().slice(0, mark).filter((p) => /401/.test(p)).length;
    const after = s.problems().slice(mark);
    record("access token: a wrong token is refused with a message, the right one opens the app, pages then load without 401s", form === 1 && refused && stillOutside && inside && refusedRequests >= 1 && after.length === 0, `login form=${form} wrong refused=${refused} still outside=${stillOutside} accepted=${inside} refused requests=${refusedRequests} problems after login=${JSON.stringify(after.slice(0, 3))}`);
    await page.locator("button[title^='저장된 접근 토큰을 지우고']").click();
    await sleep(800);
    record("logout returns to the login screen and the token is not sent again", (await page.locator("input[name=token]").count()) === 1 && (await page.locator(".sidebar").count()) === 0, `login form=${await page.locator("input[name=token]").count()} sidebar=${await page.locator(".sidebar").count()}`);
    await s.ctx.close();
  }

  // ------------------------------------------------------------ phone width
  {
    const s = await session(browser, { token: TOKEN, viewport: { width: 390, height: 844 } });
    const { page } = s;
    await openApp(page);
    const sidebarHidden = !(await page.locator(".sidebar.open").count());
    await page.locator(".nav-toggle").click();
    await sleep(400);
    const drawer = (await page.locator(".sidebar.open").count()) === 1;
    await page.locator(".sidebar .side-item", { hasText: "대시보드" }).first().click();
    await sleep(700);
    const closed = (await page.locator(".sidebar.open").count()) === 0;
    const overflow = async () => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    const dashboard = await overflow();
    await page.locator(".nav-toggle").click();
    await sleep(300);
    await page.locator(".sidebar .side-item", { hasText: "문지기" }).first().click();
    await sleep(2500);
    const chat = await overflow();
    record("phone width: the menu is a drawer that closes after a choice, and no page scrolls sideways", sidebarHidden && drawer && closed && dashboard <= 1 && chat <= 1, `drawer opens=${drawer} closes=${closed} sideways overflow dashboard=${dashboard}px chat=${chat}px`);
    await s.ctx.close();
  }

  // ------------------------------------------------------------ theme toggle & save-as-doc preview
  {
    const s = await session(browser, { token: TOKEN });
    const { page } = s;
    await openApp(page);
    await page.locator(".side-footer button", { hasText: "라이트" }).click();
    await sleep(300);
    const lightSet = await page.evaluate(() => document.documentElement.dataset.theme === "light");
    await page.reload({ waitUntil: "domcontentloaded" });
    await waitFor(async () => (await page.locator(".sidebar").count()) === 1, 15_000, "reloaded in light theme");
    const lightKept = await page.evaluate(() => document.documentElement.dataset.theme === "light");
    await page.locator(".side-footer button", { hasText: "다크" }).click();
    await sleep(300);
    const darkBack = await page.evaluate(() => document.documentElement.dataset.theme === "dark");
    record("light/dark theme toggle persists across reload and returns to dark", lightSet && lightKept && darkBack, `light=${lightSet} kept=${lightKept} darkBack=${darkBack}`);

    await page.locator(".sidebar .side-item", { hasText: "문지기" }).first().click();
    await waitFor(async () => (await page.locator("button[title='이 답변을 워크스페이스 문서로 저장']").count()) >= 1, 15_000, "save-as-doc button visible");
    await page.locator("button[title='이 답변을 워크스페이스 문서로 저장']").first().click();
    const savedShown = await waitFor(async () => (await page.locator(".feedback-row", { hasText: "저장됨: notes/" }).count()) >= 1, 10_000, "saved doc confirmation");
    await openSide(page, "📁 파일 · 지식");
    await page.locator(".files-tabs button", { hasText: "워크스페이스" }).click();
    await waitFor(async () => (await page.locator(".file-row", { hasText: "notes" }).count()) >= 1, 10_000, "notes folder listed");
    await page.locator(".file-row", { hasText: "notes" }).first().click();
    await waitFor(async () => (await page.locator(".file-row", { hasText: ".md" }).count()) >= 1, 10_000, "saved md file listed");
    await page.locator(".file-row", { hasText: ".md" }).first().click();
    const previewBtn = page.locator("button", { hasText: "마크다운 미리보기" });
    const hasPreview = await waitFor(async () => (await previewBtn.count()) === 1, 10_000, "markdown preview button");
    await previewBtn.click();
    await sleep(400);
    const renderedPreview = (await page.locator(".files-preview .card.md").count()) === 1;
    record("save assistant answer as workspace doc and preview its markdown in Files", savedShown && hasPreview && renderedPreview && s.problems().length === 0, `saved=${savedShown} previewBtn=${hasPreview} rendered=${renderedPreview} problems=${JSON.stringify(s.problems().slice(0, 3))}`);
    await s.ctx.close();
  }

  // ------------------------------------------------------------ interrupted job: review card, retry, dismiss
  {
    // the server answers this part only with the token, so the harness's own api() is not enough
    const tapi = (p: string, init: RequestInit = {}) => api(p, { ...init, headers: { Authorization: `Bearer ${TOKEN}`, ...((init.headers as Record<string, string>) ?? {}) } });
    const idleAuth = (convId: string) => tapi("/api/queue").then((r) => !(r.body as { conversation_id: string; status: string }[]).some((j) => j.conversation_id === convId && ["pending", "running"].includes(j.status)));
    const job = (id: string) => tapi("/api/queue").then((r) => (r.body as { id: string; status: string; result: string | null }[]).find((j) => j.id === id));
    const s = await session(browser, { token: TOKEN });
    const { page } = s;
    await openApp(page);
    const boot = (await tapi("/api/bootstrap")).body as { bots: { id: string; name: string }[]; conversations: { id: string; kind: string; bot_id: string }[] };
    const bot = boot.bots.find((b) => b.name === "문지기")!;
    const conv = boot.conversations.find((c) => c.kind === "dm" && c.bot_id === bot.id)!;
    const openChat = async (): Promise<void> => {
      await page.locator(".sidebar .side-item", { hasText: "문지기" }).first().click();
      await waitFor(async () => (await page.locator(".chat-page").count()) === 1 && /문지기/.test(await title(page)), 15_000, "문지기's conversation opens");
    };
    // the page shows the newest job of the conversation when it is 'interrupted' (it used to say nothing, and the ask was to retry blind)
    const insert = (id: string, prompt: string, at: number): void => {
      const db = new DatabaseSync(path.join(dataDir, "openbot.db"));
      db.prepare("INSERT INTO queue_jobs (id, bot_id, conversation_id, prompt, source, status, result, created_at, finished_at) VALUES (?,?,?,?,?,?,?,?,?)")
        .run(id, bot.id, conv.id, prompt, "user", "interrupted", "서버 재시작으로 중단됨(UI 게이트)", at, at + 1);
      db.close();
    };
    const card = page.locator("[role=status]", { hasText: "중단된 작업" });
    const replies = page.locator(".msg.assistant .bubble.md");

    insert("ui-interrupted-retry", "중단된 작업을 이어서", Date.now() + 60_000);
    await openChat();
    const shown = await waitFor(async () => (await card.count()) === 1 && (await card.innerText()).includes("UI 게이트"), 15_000, "interrupted job card");
    const before = await replies.count();
    await card.locator("button", { hasText: "리뷰 후 재시도" }).click();
    const cardGone = await waitFor(async () => (await card.count()) === 0, 10_000, "card leaves after retry");
    let retriedAs = "";
    const ran = await waitFor(async () => {
      const old = await job("ui-interrupted-retry");
      const next = ((await tapi("/api/queue")).body as { id: string; conversation_id: string; status: string; prompt: string }[]).find((j) => j.conversation_id === conv.id && j.prompt === "중단된 작업을 이어서" && j.id !== "ui-interrupted-retry");
      if (old?.status !== "retried" || next?.status !== "done") return false;
      retriedAs = next.id;
      return true;
    }, 60_000, "retried job runs to the end");
    const answered = await waitFor(async () => (await replies.count()) > before && idleAuth(conv.id), 30_000, "the retried job's answer is in the conversation");
    record("an interrupted job shows a review card in its conversation; retry runs it again and the card leaves",
      shown && cardGone && ran && answered,
      `card=${shown} card gone=${cardGone} old job=${(await job("ui-interrupted-retry"))?.status} new job=${retriedAs ? (await job(retriedAs))?.status : "missing"} answered=${answered}`);

    // dismissing is for a job whose partial effects are all the person wanted: it ends without running again
    insert("ui-interrupted-dismiss", "굳이 다시 돌릴 필요 없는 작업", Date.now() + 120_000);
    await openApp(page);
    await openChat();
    const shownAgain = await waitFor(async () => (await card.count()) === 1 && (await card.innerText()).includes("UI 게이트"), 15_000, "second interrupted job card");
    await card.locator("button", { hasText: "무시" }).click();
    const goneAgain = await waitFor(async () => (await card.count()) === 0 && (await job("ui-interrupted-dismiss"))?.status === "cancelled", 10_000, "dismissed job ends as cancelled");
    await sleep(1500);
    const notRun = ((await tapi("/api/queue")).body as { prompt: string }[]).filter((j) => j.prompt === "굳이 다시 돌릴 필요 없는 작업").length === 1;
    record("an interrupted job can be dismissed: the card leaves, the job ends as cancelled, nothing runs",
      shownAgain && goneAgain && notRun && s.problems().length === 0,
      `card=${shownAgain} gone=${goneAgain} job=${(await job("ui-interrupted-dismiss"))?.status} ran again=${!notRun} problems=${JSON.stringify(s.problems().slice(0, 3))}`);
    await s.ctx.close();
  }

  // ------------------------------------------------------------ a tool that needs approval, decided in the conversation
  {
    const tapi = (p: string, init: RequestInit = {}) => api(p, { ...init, headers: { Authorization: `Bearer ${TOKEN}`, ...((init.headers as Record<string, string>) ?? {}) } });
    const idleAuth = (convId: string) => tapi("/api/queue").then((r) => !(r.body as { conversation_id: string; status: string }[]).some((j) => j.conversation_id === convId && ["pending", "running"].includes(j.status)));
    const s = await session(browser, { token: TOKEN });
    const { page } = s;
    await openApp(page);
    // the safe policy asks before terminal.exec; an earlier check may have left another policy in place
    await tapi("/api/tool-policies/presets/safe/apply", { method: "POST" });
    const boot = (await tapi("/api/bootstrap")).body as { bots: { id: string; name: string }[]; conversations: { id: string; kind: string; bot_id: string }[] };
    const bot = boot.bots.find((b) => b.name === "문지기")!;
    const conv = boot.conversations.find((c) => c.kind === "dm" && c.bot_id === bot.id)!;
    await page.locator(".sidebar .side-item", { hasText: "문지기" }).first().click();
    await waitFor(async () => (await page.locator(".chat-page").count()) === 1, 15_000, "문지기's conversation opens");
    const composer = page.locator("textarea[placeholder^='메시지 입력']").first();
    const banner = page.locator(".approval-banner");
    const receipt = (label: "승인됨" | "거부됨") => page.locator(".card.small", { has: page.locator(".badge", { hasText: label }) }).filter({ hasText: "terminal.exec" });
    // what the server recorded for every terminal.exec of the conversation: the card only shows the command
    const runs = async (): Promise<number> => ((await tapi(`/api/conversations/${conv.id}/messages`)).body as { role: string; tool_name?: string; tool_result?: string }[])
      .filter((m) => m.role === "tool" && m.tool_name === "terminal.exec")
      .map((m) => JSON.parse(String(m.tool_result ?? "{}")) as { exitCode?: number; stdout?: string })
      .filter((r) => r.exitCode === 0 && String(r.stdout ?? "").includes("hello from mock bot")).length;
    const cards = page.locator(".tool-card", { hasText: "terminal.exec" });

    await composer.fill("terminal 로 run 해줘");
    await composer.press("Enter");
    // the ask used to live in the Inbox only: in the conversation the turn looked stuck until the person found another page
    const asked = await waitFor(async () => (await banner.count()) === 1 && /terminal\.exec/.test(await banner.innerText()), 30_000, "approval banner in the conversation");
    const askedText = asked ? (await banner.innerText()).replace(/\s+/g, " ") : "";
    const runsBefore = await runs();
    await banner.getByRole("button", { name: "승인", exact: true }).click();
    const approved = await waitFor(async () => (await receipt("승인됨").count()) >= 1 && (await banner.count()) === 0 && idleAuth(conv.id), 60_000, "approval receipt, job finished");
    const ranOnce = await waitFor(async () => (await runs()) === runsBefore + 1 && (await cards.filter({ hasNot: page.locator(".tool-head", { hasText: "실행 중" }) }).count()) >= 1, 15_000, "the approved command ran and its card is no longer pending");
    const receiptsAfterApprove = await receipt("승인됨").count();

    // a refusal leaves its own trace, and nothing runs
    await composer.fill("terminal 로 run 해줘 한 번 더");
    await composer.press("Enter");
    const askedAgain = await waitFor(async () => (await banner.count()) === 1, 30_000, "second approval banner");
    await banner.getByRole("button", { name: "거부", exact: true }).click();
    const denied = await waitFor(async () => (await receipt("거부됨").count()) >= 1 && (await banner.count()) === 0 && idleAuth(conv.id), 60_000, "denial receipt, job finished");
    await sleep(1000);
    const nothingRan = (await runs()) === runsBefore + 1;
    record("a tool that needs approval asks inside the conversation, and the decision stays there as a receipt",
      asked && /승인 대기 중/.test(askedText) && approved && ranOnce && receiptsAfterApprove === 1 && askedAgain && denied && nothingRan && s.problems().length === 0,
      `asked="${askedText.slice(0, 60)}" approved receipt=${approved} command ran=${ranOnce} refused receipt=${denied} nothing ran after refusal=${nothingRan} problems=${JSON.stringify(s.problems().slice(0, 3))}`);
    await s.ctx.close();
  }

  // ------------------------------------------------------------ a file changed elsewhere while it was open in the editor
  {
    const tapi = (p: string, init: RequestInit = {}) => api(p, { ...init, headers: { Authorization: `Bearer ${TOKEN}`, ...((init.headers as Record<string, string>) ?? {}) } });
    const put = (content: string) => tapi("/api/files/content", { method: "PUT", body: JSON.stringify({ scope: "workspace", path: "conflict-note.md", content }) });
    const onDisk = async (): Promise<string> => String((await tapi("/api/files/content?scope=workspace&path=conflict-note.md")).body.content);
    const s = await session(browser, { token: TOKEN });
    const { page } = s;
    await openApp(page);
    await put("first version\n");
    await openSide(page, "📁 파일 · 지식");
    await page.locator(".files-tabs .btn", { hasText: "워크스페이스" }).click();
    await page.locator(".file-row", { hasText: "conflict-note.md" }).first().click();
    const editor = page.locator(".file-editor");
    const opened = await waitFor(async () => (await editor.count()) === 1 && (await editor.inputValue()) === "first version\n", 15_000, "file open in the editor");
    const save = page.locator(".files-preview button", { hasText: "저장" });
    const alert = page.locator(".files-preview [role=alert]");
    const note = page.locator(".files-preview .feedback");

    // the draft is worth more than either version: a blind save used to overwrite what the bot had just written
    await editor.fill("my draft\n");
    await put("changed by the bot\n");
    await save.click();
    const stopped = await waitFor(async () => (await alert.count()) === 1, 10_000, "save stopped with a conflict card");
    const stoppedText = stopped ? (await alert.innerText()).replace(/\s+/g, " ") : "";
    const draftKept = (await editor.inputValue()) === "my draft\n";
    const notClobbered = (await onDisk()) === "changed by the bot\n";
    const saidWhy = /저장을 멈췄습니다/.test(await note.innerText());
    await alert.getByRole("button", { name: "내 초안으로 덮어쓰기" }).click();
    const overwrote = await waitFor(async () => (await onDisk()) === "my draft\n" && (await alert.count()) === 0, 10_000, "draft written by choice");

    // the other way out: take the newer file and drop the draft
    await editor.fill("second draft\n");
    await put("changed once more\n");
    await save.click();
    const stoppedAgain = await waitFor(async () => (await alert.count()) === 1, 10_000, "second conflict card");
    await alert.getByRole("button", { name: "최신 내용 불러오기" }).click();
    const reloaded = await waitFor(async () => (await editor.inputValue()) === "changed once more\n" && (await alert.count()) === 0, 10_000, "newer file loaded");
    const stillTheirs = (await onDisk()) === "changed once more\n";
    // the 409 that does the asking is the browser's own console line, not a fault of the page
    const faults = s.problems().filter((p) => !/\b409\b/.test(p));
    record("saving a file that changed elsewhere is stopped with a reason; the draft survives, and the person chooses which version wins",
      opened && stopped && /외부\(또는 봇\)에서 변경되었습니다/.test(stoppedText) && draftKept && notClobbered && saidWhy && overwrote && stoppedAgain && reloaded && stillTheirs && faults.length === 0,
      `opened=${opened} stopped="${stoppedText.slice(0, 50)}" draft kept=${draftKept} other version intact=${notClobbered} overwrite by choice=${overwrote} reload newer=${reloaded} problems=${JSON.stringify(faults.slice(0, 3))}`);
    await s.ctx.close();
  }

  await browser.close();
} catch (err) {
  console.error(err instanceof Error ? err.stack ?? err.message : String(err));
  results.push({ name: "the UI gate ran to the end", pass: false, detail: String(err instanceof Error ? err.message : err).slice(0, 200) });
  if (/Executable doesn't exist|playwright install/.test(String(err))) console.error("\nChromium for Playwright is not installed: pnpm --filter @openbot/server exec playwright install chromium");
} finally {
  await stopServer();
  fixture?.server.close();
  await fsp.rm(dataDir, { recursive: true, force: true }).catch(() => undefined);
}

const failed = results.filter((r) => !r.pass);
console.log(`\n=== UI gate: ${results.length - failed.length}/${results.length} passed ===`);
for (const f of failed) console.log(`FAILED: ${f.name} — ${f.detail}`);
process.exit(failed.length > 0 ? 1 : 0);
