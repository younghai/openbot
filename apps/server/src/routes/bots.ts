import { Hono } from "hono";
import { z } from "zod";
import { db, uid, now } from "../db.js";
import { getOrCreateDmConversation } from "../agent/loop.js";
import { BOT_TEMPLATES, type BotTemplate } from "../bot-templates.js";

export const botsRouter = new Hono();

const CreateBot = z.object({
  name: z.string().trim().min(1).max(60),
  emoji: z.string().max(8).optional(),
  persona: z.string().max(4000).optional(),
  providerId: z.string().optional(),
  computerId: z.string().optional(),
  ttsProvider: z.enum(["browser", "elevenlabs", "openai", "cartesia", "fish"]).optional(),
});

botsRouter.post("/bots", async (c) => {
  const parsed = CreateBot.safeParse(await c.req.json().catch(() => ({})));
  if (!parsed.success) return c.json({ error: "invalid body", issues: parsed.error.issues.slice(0, 3) }, 400);
  const body = parsed.data;
  const id = uid();
  db.prepare("INSERT INTO bots (id, name, emoji, persona, provider_id, computer_id, tts_provider, status, created_at) VALUES (?,?,?,?,?,?,?,?,?)").run(
    id, body.name, body.emoji ?? "🤖", body.persona ?? "", body.providerId || null, body.computerId || null, body.ttsProvider ?? "browser", "active", now()
  );
  const conv = getOrCreateDmConversation(id);
  return c.json({ id, conversationId: conv.id }, 201);
});

// The same rules as creating one. This route used to copy name, status, persona and the rest
// unchecked, so an empty name or an unknown status could be saved here and nowhere else.
// The edit modal sends null to take a bot off its model or computer, so those two accept null.
const UpdateBot = CreateBot.partial().extend({
  providerId: z.string().nullable().optional(),
  computerId: z.string().nullable().optional(),
  status: z.enum(["active", "paused"]).optional(),
  policyPreset: z.unknown().optional(), // "" | null = follow the global policy; checked by normalizeBotPreset
});
const COLUMN: Record<string, string> = { providerId: "provider_id", computerId: "computer_id", ttsProvider: "tts_provider" };

botsRouter.patch("/bots/:id", async (c) => {
  const parsed = UpdateBot.safeParse(await c.req.json().catch(() => ({})));
  if (!parsed.success) return c.json({ error: "invalid body", issues: parsed.error.issues.slice(0, 3) }, 400);
  const body = parsed.data;
  const bot = db.prepare("SELECT * FROM bots WHERE id=?").get(c.req.param("id")) as Record<string, unknown> | undefined;
  if (!bot) return c.json({ error: "bot not found" }, 404);
  const { policyPreset, ...fields } = body;
  if (policyPreset !== undefined) {
    const { normalizeBotPreset } = await import("../approvals.js");
    try {
      db.prepare("UPDATE bots SET policy_preset=? WHERE id=?").run(normalizeBotPreset(policyPreset), String(bot.id));
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  }
  const keys = Object.keys(fields) as (keyof typeof fields)[];
  const sets = keys.map((k) => `${COLUMN[k] ?? k}=?`).join(", ");
  if (sets) db.prepare(`UPDATE bots SET ${sets} WHERE id=?`).run(...keys.map((k) => fields[k] ?? null), String(bot.id));
  if (fields.status === "active") void import("../queue.js").then((m) => m.kickQueue());
  return c.json({ ok: true });
});

botsRouter.delete("/bots/:id", async (c) => {
  const id = c.req.param("id");
  if (!db.prepare("SELECT 1 FROM bots WHERE id=?").get(id)) return c.json({ ok: true });
  const { requestStop } = await import("../queue.js");
  const { decideApproval } = await import("../approvals.js");
  // A bot that is working stops before its rows go. Measured before this: the run went on
  // after deletion and wrote messages into a conversation that no longer existed.
  for (const job of db.prepare("SELECT id FROM queue_jobs WHERE bot_id=? AND status='running'").all(id) as { id: string }[]) requestStop(job.id);
  for (const a of db.prepare("SELECT id FROM approvals WHERE bot_id=? AND status='pending'").all(id) as { id: string }[]) decideApproval(a.id, "denied");
  // rows written for this bot's (already removed or about to be removed) conversations
  db.prepare("DELETE FROM messages WHERE bot_id=? AND conversation_id NOT IN (SELECT id FROM conversations)").run(id);
  db.prepare("DELETE FROM message_feedback WHERE conversation_id IN (SELECT id FROM conversations WHERE bot_id=?)").run(id);
  db.prepare("UPDATE tasks SET conversation_id=NULL WHERE conversation_id IN (SELECT id FROM conversations WHERE bot_id=?)").run(id);
  db.prepare("DELETE FROM messages WHERE conversation_id IN (SELECT id FROM conversations WHERE bot_id=?)").run(id);
  db.prepare("DELETE FROM conversations WHERE bot_id=?").run(id);
  db.prepare("DELETE FROM memories WHERE bot_id=?").run(id);
  db.prepare("DELETE FROM routines WHERE bot_id=?").run(id);
  // an interrupted job waits for a review that nobody can give once the bot is gone
  db.prepare("DELETE FROM queue_jobs WHERE bot_id=? AND status IN ('pending','running','interrupted')").run(id);
  db.prepare("DELETE FROM channel_members WHERE bot_id=?").run(id);
  db.prepare("UPDATE tasks SET assignee_bot_id=NULL WHERE assignee_bot_id=?").run(id);
  // indexes and saved rules only this bot could use
  db.prepare("DELETE FROM knowledge_fts WHERE bot_id=?").run(id);
  db.prepare("DELETE FROM knowledge_vec WHERE bot_id=?").run(id);
  db.prepare("DELETE FROM skill_proposals WHERE bot_id=?").run(id);
  db.prepare("DELETE FROM approval_allows WHERE bot_id=?").run(id);
  db.prepare("DELETE FROM bots WHERE id=?").run(id);
  void import("../tools/browser.js").then((m) => m.disposeBotBrowser(id)).catch(() => undefined);
  void import("../tools/python.js").then((m) => m.closeBotPythonSession(id)).catch(() => undefined);
  return c.json({ ok: true });
});

botsRouter.get("/bots/:id/memories", (c) => {
  return c.json(db.prepare("SELECT * FROM memories WHERE bot_id=? ORDER BY created_at DESC").all(c.req.param("id")));
});

botsRouter.delete("/memories/:id", (c) => {
  db.prepare("DELETE FROM memories WHERE id=?").run(c.req.param("id"));
  return c.json({ ok: true });
});

botsRouter.post("/bots/:id/duplicate", (c) => {
  const src = db.prepare("SELECT * FROM bots WHERE id=?").get(c.req.param("id")) as Record<string, unknown> | undefined;
  if (!src) return c.json({ error: "bot not found" }, 404);
  const id = uid();
  const name = String(src.name) + " (\uc0ac\ubcf8)";
  // the copy keeps the model and computer of the original: left out, it silently ran on the default ones
  db.prepare("INSERT INTO bots (id, name, emoji, persona, tts_provider, status, created_at, policy_preset, provider_id, computer_id) VALUES (?,?,?,?,?,'active',?,?,?,?)").run(
    id, name, String(src.emoji ?? "\ud83e\udd16"), String(src.persona ?? ""), String(src.tts_provider ?? "browser"), now(), (src.policy_preset as string | null) ?? null,
    (src.provider_id as string | null) ?? null, (src.computer_id as string | null) ?? null
  );
  const conv = getOrCreateDmConversation(id);
  return c.json({ id, name, conversationId: conv.id }, 201);
});

// ---------------------------------------------------------------- bot templates (n8n pattern)

botsRouter.get("/bot-templates", (c) => c.json(BOT_TEMPLATES));

botsRouter.post("/bot-templates/:id/create", async (c) => {
  const tpl = BOT_TEMPLATES.find((t) => t.id === c.req.param("id"));
  if (!tpl) return c.json({ error: "template not found" }, 404);
  const body = await c.req.json<{ name?: string }>().catch(() => ({ name: "" }));
  const name = (body.name ?? "").trim() || tpl.title;
  const id = uid();
  db.prepare("INSERT INTO bots (id, name, emoji, persona, tts_provider, status, created_at) VALUES (?,?,?,?,?,'active',?)").run(
    id, name, tpl.emoji, tpl.persona, "browser", now()
  );
  const conv = getOrCreateDmConversation(id);
  // starter routines
  for (const r of tpl.routines) {
    try {
      const { parseCron } = await import("../cron.js");
      parseCron(r.cron);
      db.prepare("INSERT INTO routines (id, bot_id, name, cron, prompt, enabled, failure_count, created_at) VALUES (?,?,?,?,?,1,0,?)").run(
        uid(), id, r.name, r.cron, r.prompt, now()
      );
    } catch { /* bad cron: skip */ }
  }
  // the template's policy belongs to THIS bot — never to the global table (see policyFor)
  db.prepare("UPDATE bots SET policy_preset=? WHERE id=?").run(tpl.policyPreset, id);
  // send the first message so the bot immediately proves itself
  const { enqueueFromHttp } = await import("../chat.js");
  void enqueueFromHttp(conv.id, tpl.firstMessage);
  return c.json({ id, conversationId: conv.id, name, template: tpl.id, routines: tpl.routines.length }, 201);
});
