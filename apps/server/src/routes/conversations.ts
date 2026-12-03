import { Hono } from "hono";
import { z } from "zod";
import { db, uid, now } from "../db.js";
import { getOrCreateDmConversation } from "../agent/loop.js";
import { broadcast } from "../events.js";
import { enqueueJob, listJobs, cancelJob, listInterruptedJobs, retryInterruptedJob, dismissInterruptedJob } from "../queue.js";
import type { ChatAttachment } from "../chat.js";

export const conversationsRouter = new Hono();

const DEFAULT_PAGE = 60;

const SendMessage = z.object({
  content: z.string().max(100_000).optional().default(""),
  attachments: z.array(z.object({
    path: z.string().max(200).regex(/^[A-Za-z0-9._-]+$/),
    name: z.string().max(200).optional(),
    contentType: z.string().max(100).optional(),
  })).max(4).optional(),
});

conversationsRouter.post("/conversations", async (c) => {
  const body = await c.req.json<Record<string, unknown>>();
  if (body.kind === "channel") {
    const title = String(body.title ?? "").trim() || "channel";
    const botIds = Array.isArray(body.botIds) ? (body.botIds as string[]) : [];
    const id = uid();
    db.prepare("INSERT INTO conversations (id, kind, title, bot_id, created_at) VALUES (?,?,?,?,?)").run(id, "channel", title, null, now());
    const ins = db.prepare("INSERT OR IGNORE INTO channel_members (conversation_id, bot_id) VALUES (?,?)");
    for (const botId of botIds) ins.run(id, botId);
    return c.json({ id, kind: "channel", title }, 201);
  }
  const botId = String(body.botId ?? "");
  const bot = db.prepare("SELECT id FROM bots WHERE id=?").get(botId);
  if (!bot) return c.json({ error: "botId required for dm" }, 400);
  const conv = getOrCreateDmConversation(botId);
  return c.json(conv, 201);
});

// Paginated: ?before=<created_at ms>&limit=<n>. Without params → latest page (ascending order kept).
conversationsRouter.get("/conversations/:id/messages", (c) => {
  const id = c.req.param("id");
  const before = Number(c.req.query("before") ?? 0);
  const limit = Math.min(Number(c.req.query("limit") ?? DEFAULT_PAGE), 200);
  // feedback = the message's 👍/👎 ("up" | "down" | null), so the chat can show which one is set
  const select = "SELECT m.*, (SELECT f.rating FROM message_feedback f WHERE f.message_id=m.id LIMIT 1) AS feedback FROM messages m";
  const rows = before > 0
    ? (db.prepare(`${select} WHERE m.conversation_id=? AND m.created_at < ? ORDER BY m.created_at DESC LIMIT ?`).all(id, before, limit) as unknown[]).reverse()
    : (db.prepare(`${select} WHERE m.conversation_id=? ORDER BY m.created_at DESC LIMIT ?`).all(id, limit) as unknown[]).reverse();
  return c.json(rows);
});

conversationsRouter.patch("/conversations/:id/members", async (c) => {
  const id = c.req.param("id");
  const conv = db.prepare("SELECT * FROM conversations WHERE id=?").get(id) as { kind: string } | undefined;
  if (!conv || conv.kind !== "channel") return c.json({ error: "channel conversation not found" }, 404);
  const body = await c.req.json<{ botIds?: unknown }>();
  const botIds = Array.isArray(body.botIds) ? (body.botIds as string[]) : [];
  for (const botId of botIds) {
    if (!db.prepare("SELECT 1 FROM bots WHERE id=?").get(botId)) return c.json({ error: `unknown bot ${botId}` }, 400);
  }
  db.prepare("DELETE FROM channel_members WHERE conversation_id=?").run(id);
  const ins = db.prepare("INSERT OR IGNORE INTO channel_members (conversation_id, bot_id) VALUES (?,?)");
  for (const botId of botIds) ins.run(id, botId);
  return c.json({ ok: true, members: botIds.length });
});

conversationsRouter.post("/conversations/:id/messages", async (c) => {
  const convId = c.req.param("id");
  const parsed = SendMessage.safeParse(await c.req.json().catch(() => ({})));
  if (!parsed.success) return c.json({ error: "invalid body", issues: parsed.error.issues.slice(0, 3) }, 400);
  const { content, attachments } = parsed.data;
  const conv = db.prepare("SELECT * FROM conversations WHERE id=?").get(convId) as { kind: string; bot_id: string | null } | undefined;
  if (!conv) return c.json({ error: "conversation not found" }, 404);
  if (!content.trim() && !attachments?.length) return c.json({ error: "content required" }, 400);
  const { enqueueFromHttp } = await import("../chat.js");
  const res = await enqueueFromHttp(convId, content, attachments as ChatAttachment[] | undefined);
  if (typeof res === "string" && res.startsWith("__")) {
    const steered = res.replace(/^__|$/g, "").replace(/__/g, "");
    return c.json({ jobId: null, steered }, 202);
  }
  return c.json({ jobId: res }, 202);
});

// ---------------------------------------------------------------- rename, responder mode, delete

const UpdateConversation = z.object({
  title: z.string().trim().min(1).max(80).nullable().optional(),
  responderMode: z.enum(["all", "lead", "auto"]).optional(),
  instructions: z.string().trim().max(1000).nullable().optional(),
});

/** The name a channel goes by in the list; a direct conversation is named after its bot instead. */
conversationsRouter.patch("/conversations/:id", async (c) => {
  const id = c.req.param("id");
  const conv = db.prepare("SELECT * FROM conversations WHERE id=?").get(id) as { kind: string } | undefined;
  if (!conv) return c.json({ error: "conversation not found" }, 404);
  const parsed = UpdateConversation.safeParse(await c.req.json().catch(() => ({})));
  if (!parsed.success) return c.json({ error: "invalid body", issues: parsed.error.issues.slice(0, 3) }, 400);
  const body = parsed.data;
  const sets: string[] = [];
  const values: (string | null)[] = [];
  if (body.title !== undefined) { sets.push("title=?"); values.push(body.title); }
  // who answers is a channel's question; a direct conversation has one bot
  if (body.responderMode !== undefined && conv.kind === "channel") { sets.push("responder_mode=?"); values.push(body.responderMode); }
  if (body.instructions !== undefined) { sets.push("instructions=?"); values.push(body.instructions || null); }
  if (sets.length) db.prepare(`UPDATE conversations SET ${sets.join(", ")} WHERE id=?`).run(...values, id);
  if (body.title !== undefined) broadcast({ type: "conversation.renamed", conversationId: id, title: body.title ?? "" });
  return c.json({ ok: true });
});

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * A channel is removed. A direct conversation is the bot's place in the list, so it stays and
 * loses what was said in it. Either way nothing may keep writing into it afterwards: a job that
 * is running in it is stopped first and an open question is closed.
 */
conversationsRouter.delete("/conversations/:id", async (c) => {
  const id = c.req.param("id");
  const conv = db.prepare("SELECT * FROM conversations WHERE id=?").get(id) as { kind: string } | undefined;
  if (!conv) return c.json({ ok: true });
  const { requestStop } = await import("../queue.js");
  const { decideApproval } = await import("../approvals.js");
  const running = () => db.prepare("SELECT COUNT(*) AS n FROM queue_jobs WHERE conversation_id=? AND status='running'").get(id) as { n: number };
  for (const job of db.prepare("SELECT id FROM queue_jobs WHERE conversation_id=? AND status='running'").all(id) as { id: string }[]) requestStop(job.id);
  for (let i = 0; i < 50 && running().n > 0; i++) await sleep(100);
  for (const a of db.prepare("SELECT id FROM approvals WHERE conversation_id=? AND status='pending'").all(id) as { id: string }[]) decideApproval(a.id, "denied");
  db.prepare("DELETE FROM message_feedback WHERE conversation_id=?").run(id);
  db.prepare("DELETE FROM messages WHERE conversation_id=?").run(id);
  db.prepare("DELETE FROM queue_jobs WHERE conversation_id=? AND status IN ('pending','running','interrupted')").run(id);
  if (conv.kind === "channel") {
    db.prepare("DELETE FROM channel_members WHERE conversation_id=?").run(id);
    db.prepare("UPDATE tasks SET conversation_id=NULL WHERE conversation_id=?").run(id);
    db.prepare("DELETE FROM conversations WHERE id=?").run(id);
  } else {
    db.prepare("UPDATE conversations SET title=NULL WHERE id=?").run(id);
  }
  broadcast({ type: conv.kind === "channel" ? "conversation.deleted" : "conversation.cleared", conversationId: id });
  return c.json({ ok: true, removed: conv.kind === "channel" });
});

conversationsRouter.get("/audit", (c) => {
  const limit = Math.min(Number(c.req.query("limit") ?? 100), 1000);
  const botId = c.req.query("botId");
  const nobody = c.req.query("nobody") === "1"; // 아무도 안 볼 때 한 일 (routine/handoff) — CK initiator 필터
  const where: string[] = [];
  const params: (string | number)[] = [];
  if (botId) { where.push("bot_id=?"); params.push(botId); }
  if (nobody) { where.push("initiator != 'person'"); }
  const sql = `SELECT * FROM audit_log ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY id DESC LIMIT ?`;
  params.push(limit);
  const rows = db.prepare(sql).all(...params);
  return c.json(rows);
});

conversationsRouter.get("/queue", (c) => c.json(listJobs(100)));
conversationsRouter.get("/queue/interrupted", (c) => c.json(listInterruptedJobs(20)));
conversationsRouter.post("/queue/:id/cancel", (c) => c.json({ ok: cancelJob(c.req.param("id")) }));
conversationsRouter.post("/queue/:id/retry", (c) => {
  const res = retryInterruptedJob(c.req.param("id"));
  return res.ok ? c.json(res, 202) : c.json({ error: res.error }, res.code);
});
conversationsRouter.post("/queue/:id/dismiss", (c) => {
  const res = dismissInterruptedJob(c.req.param("id"));
  return res.ok ? c.json(res) : c.json({ error: res.error }, res.code);
});
