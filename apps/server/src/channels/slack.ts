import { db } from "../db.js";
import { onEvent } from "../events.js";
import { enqueueFromHttp } from "../chat.js";
import { getOrCreateDmConversation } from "../agent/loop.js";
import { notify } from "../notifications.js";
import { credentialFor } from "../voice.js";

/**
 * Slack channel gateway: reads the channels the bot is a member of by polling
 * conversations.history — one channel a round — and answers in them. Needs the SLACK_BOT_TOKEN
 * (xoxb-) credential.
 *
 * Polling carries messages and nothing else. A button's press reaches an app only through Socket
 * Mode or a request URL, neither of which this has, so an approval is announced here and decided
 * in OpenBot's own screen. (The announcement used to carry buttons. They went nowhere.)
 *
 * This used to poll only the channels it was already bound to, and "/start" — the one message that
 * binds a channel — could only be seen by that same polling. With nothing bound, nothing was read.
 */

const channelBinds = new Map<string, string>(); // slack channel id -> bot id
let running = false;
/** The newest message brought from each channel, as a Slack ts. A channel first seen now starts there:
 *  what was said before the bot arrived was not said to it. */
const lastTs = new Map<string, string>();

function botToken(): string | null { return credentialFor("SLACK_BOT_TOKEN") ?? null; }

async function api(method: string, path: string, body?: unknown): Promise<unknown> {
  const res = await fetch(`https://slack.com/api${path}`, {
    method,
    headers: { authorization: `Bearer ${botToken()}`, "content-type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15_000),
  });
  const json = (await res.json()) as { ok: boolean; error?: string };
  if (!json.ok) throw new Error(`Slack ${path}: ${json.error}`);
  return json;
}

async function sendText(channel: string, text: string): Promise<void> {
  // split long messages (Slack limit: ~40000, keep readable at 3500)
  const parts: string[] = [];
  let rest = text;
  while (rest.length > 3500) {
    const cut = rest.lastIndexOf("\n", 3500) > 1000 ? rest.lastIndexOf("\n", 3500) : 3500;
    parts.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  if (rest) parts.push(rest);
  for (let i = 0; i < parts.length; i++) {
    const content = parts.length > 1 ? `${parts[i]}\n(${i + 1}/${parts.length})` : parts[i];
    await api("POST", "/chat.postMessage", { channel, text: content }).catch(() => undefined);
  }
}

async function handleMessage(channel: string, rawText: string, userId: string): Promise<void> {
  const text = rawText.trim();
  if (!text || userId === "USLACKBOT") return;

  const bindTarget = (): string | null => {
    const row = db.prepare("SELECT id FROM bots WHERE status='active' ORDER BY created_at LIMIT 1").get() as { id: string } | undefined;
    return row?.id ?? null;
  };

  if (text === "/start" || text.startsWith("/bind")) {
    const target = text.startsWith("/bind ") ? db.prepare("SELECT id FROM bots WHERE name=? COLLATE NOCASE").get(text.slice(5).trim()) as { id: string } | undefined : undefined;
    const botId = target?.id ?? bindTarget();
    if (!botId) { await sendText(channel, "연결할 봇이 없습니다."); return; }
    channelBinds.set(channel, botId);
    const bot = db.prepare("SELECT name FROM bots WHERE id=?").get(botId) as { name: string };
    await sendText(channel, `연결됨: ${bot.name}. 메시지를 보내면 이 봇이 답합니다.`);
    return;
  }

  const botId = channelBinds.get(channel) ?? bindTarget();
  if (!botId) return;
  const conv = getOrCreateDmConversation(botId);
  await enqueueFromHttp(conv.id, text);
}

function wireOutbound(): void {
  onEvent((event) => {
    const e = event as Record<string, unknown>;
    if (e.type === "chat.message" && e.role === "assistant" && typeof e.content === "string" && e.content) {
      for (const [channel, botId] of channelBinds) {
        const conv = getOrCreateDmConversation(botId);
        if (e.conversationId === conv.id && e.botId === botId) {
          void sendText(channel, (e.content as string).slice(0, 3500));
        }
      }
    }
    if (e.type === "approval.requested") {
      const approval = e.approval as { id: string; tool: string; args: string | null } | undefined;
      if (!approval) return;
      for (const [channel] of channelBinds) {
        void api("POST", "/chat.postMessage", {
          channel,
          text: `🔒 도구 승인 요청: *${approval.tool}*\n\`\`\`${(approval.args ?? "").slice(0, 250)}\`\`\`\nOpenBot 화면에서 승인하거나 거부하세요.`,
        }).catch(() => undefined);
      }
    }
  });
}

const POLL_MS = 3000;
/** Slack counts calls per minute and per method, however many channels there are: one channel a
 *  round keeps this under twenty history calls a minute, and the list itself is asked for rarely. */
const CHANNEL_LIST_MS = 60_000;

export function startSlackGateway(): void {
  if (running || !botToken()) return;
  running = true;
  wireOutbound();
  notify("system", "Slack 채널 연결됨", "채널의 메시지가 봇으로 전달됩니다. 도구 승인은 OpenBot 화면에서 합니다.");

  void (async function poll(): Promise<void> {
    let channels: { id: string }[] = [];
    let listFetchedAt = 0;
    let next = 0;
    while (running) {
      try {
        if (!botToken()) { running = false; return; }
        if (Date.now() - listFetchedAt > CHANNEL_LIST_MS) {
          const list = (await api("GET", "/conversations.list?types=public_channel,private_channel&exclude_archived=true&limit=200")) as { channels?: { id: string }[] };
          listFetchedAt = Date.now();
          for (const c of list.channels ?? []) if (!lastTs.has(c.id)) lastTs.set(c.id, String(Date.now() / 1000));
          channels = list.channels ?? [];
        }
        if (channels.length > 0 && running) {
          const channel = channels[next++ % channels.length].id;
          const params = new URLSearchParams({ channel, limit: "50", oldest: lastTs.get(channel) ?? "" });
          const res = await fetch(`https://slack.com/api/conversations.history?${params}`, {
            headers: { authorization: `Bearer ${botToken()}` },
            signal: AbortSignal.timeout(10_000),
          });
          const json = (await res.json()) as { ok: boolean; messages?: { ts: string; text: string; user: string; bot_id?: string }[] };
          if (json.ok && json.messages) {
            const sorted = [...json.messages].sort((a, b) => parseFloat(a.ts) - parseFloat(b.ts));
            let since = lastTs.get(channel);
            for (const msg of sorted) {
              // Slack should not send what is older than `oldest`; a message it repeats is not said twice
              if (since && parseFloat(msg.ts) <= parseFloat(since)) continue;
              since = msg.ts;
              lastTs.set(channel, msg.ts);
              if (msg.bot_id || msg.user === "USLACKBOT") continue;
              await handleMessage(channel, msg.text, msg.user);
            }
          }
        }
        if (!running) return;
        await new Promise((r) => setTimeout(r, POLL_MS));
      } catch {
        if (!running) return;
        await new Promise((r) => setTimeout(r, 5000));
      }
    }
  })();
}

export function ensureSlackGateway(): void {
  if (!running && botToken()) startSlackGateway();
}

export function stopSlackGateway(): void {
  running = false;
  clearInterval(slackPollCheck);
}

const slackPollCheck = setInterval(() => { if (!running && botToken()) startSlackGateway(); }, 15_000);
slackPollCheck.unref?.();
