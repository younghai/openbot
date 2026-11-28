import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// The two gateways this covers talk to Discord's gateway socket and to Slack's Web API. Neither
// had ever been run, and no credential is at hand to run them: reading them showed a Slack poller
// that polls only the channels it is already bound to — so "/start", the one thing that binds a
// channel, can never be seen — and a Discord client that identifies before the hello and opens a
// second connection after an invalid session. Both are driven here against fakes that speak the
// same frames and the same URLs.

const { enqueued } = vi.hoisted(() => ({ enqueued: [] as { conversationId: string; content: string }[] }));
vi.mock("../src/chat.js", () => ({
  enqueueFromHttp: vi.fn(async (conversationId: string, content: string) => {
    enqueued.push({ conversationId, content });
    return "job";
  }),
}));

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "openbot-unit-gateways-"));
process.env.OPENBOT_DATA_DIR = dataDir;
process.env.OPENBOT_SECRET = "unit-test-gateway-secret";

// ---- a Discord gateway socket that a test drives by hand
class FakeSocket {
  static sockets: FakeSocket[] = [];
  sent: string[] = [];
  closed = false;
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  constructor(public url: string) {
    FakeSocket.sockets.push(this);
    queueMicrotask(() => this.onopen?.()); // a real one opens after its handlers were set
  }
  send(data: string) { this.sent.push(data); }
  close() { this.closed = true; }
  frames(): Record<string, unknown>[] { return this.sent.map((s) => JSON.parse(s) as Record<string, unknown>); }
  receive(frame: unknown) { this.onmessage?.({ data: JSON.stringify(frame) }); }
  drop() { this.onclose?.(); } // the server went away
}
const lastSocket = () => FakeSocket.sockets.at(-1)!;

// ---- the REST side of both services
interface Call { method: string; path: string; query: URLSearchParams; body: Record<string, unknown> | undefined }
const calls: Call[] = [];
let routes: Record<string, (call: Call) => { status?: number; body?: unknown }> = {};
const fakeFetch = vi.fn(async (input: string | URL, init?: RequestInit) => {
  const url = new URL(String(input));
  const call: Call = { method: init?.method ?? "GET", path: url.pathname, query: url.searchParams, body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined };
  calls.push(call);
  const route = routes[`${call.method} ${call.path}`];
  if (!route) return new Response(`no route for ${call.method} ${call.path}`, { status: 404 });
  const out = route(call);
  // a plain stand-in: reading a real Response body waits on timers the tests have taken over
  return { ok: (out.status ?? 200) < 400, status: out.status ?? 200, json: async () => out.body, text: async () => JSON.stringify(out.body) ?? "" } as Response;
});
const named = (method: string, prefix: string) => calls.filter((c) => c.method === method && (prefix.endsWith("*") ? c.path.startsWith(prefix.slice(0, -1)) : c.path === prefix));

/** Everything the gateway imports, freshly: each test starts with no connection and no binding. */
async function load() {
  vi.resetModules();
  const db = (await import("../src/db.js")).db;
  db.prepare("DELETE FROM bots").run();
  db.prepare("DELETE FROM credentials").run(); // one test's tokens and server list are not the next one's
  db.prepare("INSERT INTO bots (id, name, emoji, persona, tts_provider, status, created_at) VALUES ('bot-1','첫 봇','🤖','','browser','active',?)").run(Date.now());
  const { setCredential } = await import("../src/voice.js");
  const { broadcast } = await import("../src/events.js");
  const discord = await import("../src/channels/discord.js");
  const slack = await import("../src/channels/slack.js");
  return { db, setCredential, broadcast, discord, slack };
}
/** Let the gateway's own awaits run — its REST call, a socket opening — without moving the clock. */
const settle = async (rounds = 8) => { for (let i = 0; i < rounds; i++) { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); await vi.advanceTimersByTimeAsync(0); } };

let approvalSeq = 0;
/** A pending approval, as the tool gateway makes one: the row, and the event every channel hears. */
function askApproval(g: Awaited<ReturnType<typeof load>>, id = `ap-${++approvalSeq}`) {
  g.db.prepare("INSERT INTO approvals (id, bot_id, conversation_id, tool, args, status, created_at) VALUES (?,?,'conv-1','terminal.exec',?, 'pending', ?)").run(id, "bot-1", '{"command":"ls"}', Date.now());
  g.broadcast({ type: "approval.requested", approval: { id, tool: "terminal.exec", args: '{"command":"ls"}' } });
  return id;
}
const approvalStatus = (g: Awaited<ReturnType<typeof load>>, id: string) => (g.db.prepare("SELECT status FROM approvals WHERE id=?").get(id) as { status: string }).status;

const HELLO = { op: 10, d: { heartbeat_interval: 30_000 } };
const message = (content: string, guild = "G-1", s = 8) => ({ op: 0, s, t: "MESSAGE_CREATE", d: { id: "m1", content, channel_id: "C1", guild_id: guild, author: { id: "u1", username: "kim", bot: false } } });

beforeEach(() => {
  vi.useFakeTimers();
  FakeSocket.sockets.length = 0;
  calls.length = 0;
  enqueued.length = 0;
  routes = {};
  vi.stubGlobal("fetch", fakeFetch);
  vi.stubGlobal("WebSocket", FakeSocket);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
afterAll(() => fs.rmSync(dataDir, { recursive: true, force: true }));

describe("the Discord gateway", () => {
  it("waits for the hello before it identifies, and identifies once", async () => {
    routes = { "GET /api/v10/gateway": () => ({ body: { url: "wss://fake.gateway/?v=10&encoding=json" } }) };
    const g = await load();
    g.setCredential("DISCORD_BOT_TOKEN", "fake-token");
    g.discord.startDiscordGateway();
    await settle();
    const socket = lastSocket();
    expect(socket.url).toBe("wss://fake.gateway/?v=10&encoding=json");
    // Discord closes a connection that identifies before it was said hello to
    expect(socket.frames()).toEqual([]);
    socket.receive(HELLO);
    expect(socket.frames().map((f) => f.op)).toEqual([2]);
    expect(socket.frames()[0].d).toMatchObject({ token: "fake-token", intents: 512 | 32768 });
  });

  it("answers a message from an allowed server, and only from one", async () => {
    routes = { "GET /api/v10/gateway": () => ({ body: { url: "wss://fake.gateway/" } }) };
    const g = await load();
    g.setCredential("DISCORD_BOT_TOKEN", "fake-token");
    g.setCredential("DISCORD_ALLOWED_GUILDS", "G-home, G-2");
    g.discord.startDiscordGateway();
    await settle();
    lastSocket().receive(HELLO);
    lastSocket().receive(message("다른 서버에서 온 글", "G-stranger"));
    await settle();
    expect(enqueued).toEqual([]);
    lastSocket().receive(message("우리 서버에서 온 글", "G-home"));
    await settle();
    expect(enqueued).toEqual([{ conversationId: expect.any(String), content: "우리 서버에서 온 글" }]);
  });

  it("with no list of servers, answers from any of them", async () => {
    routes = { "GET /api/v10/gateway": () => ({ body: { url: "wss://fake.gateway/" } }) };
    const g = await load();
    g.setCredential("DISCORD_BOT_TOKEN", "fake-token");
    g.discord.startDiscordGateway();
    await settle();
    lastSocket().receive(HELLO);
    lastSocket().receive(message("어느 서버?", "G-anywhere"));
    await settle();
    expect(enqueued).toHaveLength(1);
  });

  it("resumes the session after the connection drops", async () => {
    routes = { "GET /api/v10/gateway": () => ({ body: { url: "wss://fake.gateway/" } }) };
    const g = await load();
    g.setCredential("DISCORD_BOT_TOKEN", "fake-token");
    g.discord.startDiscordGateway();
    await settle();
    const first = lastSocket();
    first.receive(HELLO);
    first.receive({ op: 0, s: 7, t: "READY", d: { session_id: "sess-1" } });
    first.receive(message("글", "G-1", 9)); // the last sequence number heard: 9
    first.drop();
    await vi.advanceTimersByTimeAsync(5000);
    expect(FakeSocket.sockets).toHaveLength(2);
    const second = lastSocket();
    expect(second.frames()).toEqual([]);
    second.receive(HELLO);
    expect(second.frames()).toEqual([{ op: 6, d: { token: "fake-token", session_id: "sess-1", seq: 9 } }]);
  });

  it("opens one connection, not two, after Discord calls the session invalid", async () => {
    routes = { "GET /api/v10/gateway": () => ({ body: { url: "wss://fake.gateway/" } }) };
    const g = await load();
    g.setCredential("DISCORD_BOT_TOKEN", "fake-token");
    g.discord.startDiscordGateway();
    await settle();
    const first = lastSocket();
    first.receive(HELLO);
    first.receive({ op: 0, s: 1, t: "READY", d: { session_id: "sess-1" } });
    first.receive({ op: 9, d: false }); // invalid session; the server closes the socket after this
    first.drop();
    await vi.advanceTimersByTimeAsync(5000);
    expect(FakeSocket.sockets).toHaveLength(2);
    const second = lastSocket();
    second.receive(HELLO);
    // nothing left to resume: a fresh identify, with the old sequence forgotten
    expect(second.frames()).toEqual([{ op: 2, d: expect.objectContaining({ token: "fake-token" }) }]);
    second.frames();
    second.receive({ op: 11, d: null });
    // and the message that arrives is answered once, not once per connection
    second.receive(message("한 번만"));
    await settle();
    expect(enqueued).toHaveLength(1);
    // one heartbeat per interval
    await vi.advanceTimersByTimeAsync(30_000);
    expect(second.frames().filter((f) => f.op === 1)).toHaveLength(1);
  });

  it("takes a button press from an allowed server as the decision, and refuses one from elsewhere", async () => {
    routes = {
      "GET /api/v10/gateway": () => ({ body: { url: "wss://fake.gateway/" } }),
      "POST /api/v10/interactions/i1/t1/callback": () => ({ status: 204 }),
    };
    const g = await load();
    g.setCredential("DISCORD_BOT_TOKEN", "fake-token");
    g.setCredential("DISCORD_ALLOWED_GUILDS", "G-home");
    const id = askApproval(g);
    g.discord.startDiscordGateway();
    await settle();
    lastSocket().receive(HELLO);
    const click = (guild: string) => lastSocket().receive({ op: 0, s: 3, t: "INTERACTION_CREATE", d: { type: 3, guild_id: guild, id: "i1", token: "t1", data: { custom_id: `dc:ap:${id}` }, message: { channel_id: "C1" } } });
    click("G-stranger");
    await settle();
    expect(named("POST", "/api/v10/interactions*")).toHaveLength(0);
    expect(approvalStatus(g, id)).toBe("pending");
    click("G-home");
    await settle();
    expect(named("POST", "/api/v10/interactions*")).toHaveLength(1);
    expect(approvalStatus(g, id)).toBe("approved");
  });
});

describe("the Slack gateway", () => {
  const CHANNELS = [{ id: "C1", name: "general" }, { id: "C2", name: "random" }];
  /** What each channel has to give, poll by poll; a channel with nothing scripted gives nothing. */
  let script: Record<string, unknown[][]>;
  let g_credential: () => { setCredential: (key: string, value: string) => void };
  const history = (call: Call) => script[call.query.get("channel") ?? ""]?.shift() ?? [];
  const start = async () => {
    routes = {
      "GET /api/conversations.list": () => ({ body: { ok: true, channels: CHANNELS } }),
      "GET /api/conversations.history": (call) => ({ body: { ok: true, messages: history(call) } }),
      "POST /api/chat.postMessage": () => ({ body: { ok: true, ts: "1700000000.000100" } }),
    };
    const g = await load();
    g.setCredential("SLACK_BOT_TOKEN", "xoxb-fake");
    g.slack.startSlackGateway();
    await settle();
    g_credential = () => g;
    return g;
  };
  const historyCalls = () => named("GET", "/api/conversations.history");
  const polled = () => historyCalls().map((c) => c.query.get("channel"));
  const posts = () => named("POST", "/api/chat.postMessage").map((c) => ({ channel: c.body?.channel, text: c.body?.text, blocks: c.body?.blocks }));
  /** A Slack ts is seconds since the epoch with microseconds after the point. */
  const ts = (soon: number) => (Date.now() / 1000 + soon).toFixed(6);
  const START = { ts: ts(1), text: "/start", user: "U1" };

  beforeEach(() => { script = {}; });

  it("finds the channels it is in and polls them, so that /start can be seen at all", async () => {
    await start();
    expect(named("GET", "/api/conversations.list")).toHaveLength(1);
    expect(polled()).toEqual(["C1"]);
    // nothing from before the bot arrived: a channel's past is not addressed to it
    expect(Number(historyCalls()[0].query.get("oldest"))).toBeGreaterThan(Date.now() / 1000 - 5);
    await vi.advanceTimersByTimeAsync(3000);
    expect(polled()).toEqual(["C1", "C2"]);
    // the list of channels is not asked for on every round
    expect(named("GET", "/api/conversations.list")).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(3000);
    expect(polled()).toEqual(["C1", "C2", "C1"]);
  });

  it("binds on /start, then brings the channel's messages to that bot — each once", async () => {
    const said = { ts: ts(5), text: "안녕, 봇아", user: "U1" };
    script = { C1: [[START], [said], [said], [{ ts: ts(10), text: "봇이 쓴 글", user: "U2", bot_id: "B1" }], []] };
    const g = await start();                                   // round 1: C1 → /start
    expect(posts()).toEqual([{ channel: "C1", text: "연결됨: 첫 봇. 메시지를 보내면 이 봇이 답합니다.", blocks: undefined }]);
    await vi.advanceTimersByTimeAsync(3000);                   // round 2: C2
    await vi.advanceTimersByTimeAsync(3000);                   // round 3: C1 → the message
    expect(enqueued).toHaveLength(1);
    expect(enqueued[0].content).toBe("안녕, 봇아");
    // the bot's answer goes back to the channel it came from
    g.broadcast({ type: "chat.message", conversationId: enqueued[0].conversationId, botId: "bot-1", role: "assistant", content: "답했습니다" });
    await settle();
    expect(posts().at(-1)).toMatchObject({ channel: "C1", text: "답했습니다" });
    await vi.advanceTimersByTimeAsync(3000);                   // round 4: C2
    await vi.advanceTimersByTimeAsync(3000);                   // round 5: C1 → the same message again
    await vi.advanceTimersByTimeAsync(6000);                   // rounds 6, 7: C1 again → the bot's own message
    expect(enqueued).toHaveLength(1);
  });

  it("asks for an approval where it can be given: over polling, a button goes nowhere", async () => {
    script = { C1: [[START]] };
    const g = await start();
    askApproval(g);
    await settle();
    const notice = posts().find((p) => String(p.text).includes("승인 요청"));
    expect(notice).toMatchObject({ channel: "C1", blocks: undefined });
    expect(notice?.text).toMatch(/OpenBot/);
  });

  it("stops polling when the bot token is taken away", async () => {
    await start();
    expect(historyCalls()).toHaveLength(1);
    g_credential().setCredential("SLACK_BOT_TOKEN", "");
    await vi.advanceTimersByTimeAsync(6000);
    const before = historyCalls().length;
    await vi.advanceTimersByTimeAsync(9000);
    expect(historyCalls().length).toBe(before);
  });
});
