import fs from "node:fs";

import path from "node:path";
import { db, uid, now } from "../db.js";
import { MEMORY_DIR } from "../config.js";
import { registerTool } from "./gateway.js";

// ---------------------------------------------------------------- memory

registerTool({
  name: "memory.save",
  description: "Persist a long-term memory about the user or your work. Stored per-bot and injected into future conversations.",
  parameters: {
    type: "object",
    properties: { content: { type: "string", description: "the fact or preference to remember" } },
    required: ["content"],
  },
  async execute(ctx, args) {
    try {
      const conv = ctx.conversationId ? (db.prepare("SELECT kind FROM conversations WHERE id=?").get(ctx.conversationId) as { kind: string } | undefined) : undefined;
      const scope = conv?.kind === "channel" ? "channel" : "dm";
      db.prepare("UPDATE memories SET scope=? WHERE rowid=(SELECT rowid FROM memories WHERE bot_id=? ORDER BY created_at DESC LIMIT 1)").run(scope, ctx.bot.id);
    } catch { /* scope best-effort */ }
    try {
      const dir = path.join(MEMORY_DIR, slugDir(ctx.bot.name));
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, `${new Date().toISOString().slice(0, 10)}-${uid().slice(0, 4)}.md`);
      fs.writeFileSync(file, `# 기억 — ${new Date().toISOString().slice(0, 16).replace("T", " ")}\n\n${String(args.content ?? "")}\n\n- 봇: ${ctx.bot.name}\n`);
    } catch { /* file write is best-effort; db row is the source of truth */ }
    const content = String(args.content ?? "").trim();
    if (!content) throw new Error("memory content must not be empty");
    db.prepare("INSERT INTO memories (id, bot_id, content, created_at) VALUES (?,?,?,?)").run(uid(), ctx.bot.id, content.slice(0, 4000), now());
    return { saved: true };
  },
});

registerTool({
  name: "memory.search",
  description: "Search this bot's long-term memories by keyword.",
  parameters: {
    type: "object",
    properties: { query: { type: "string", description: "search keyword" } },
    required: ["query"],
  },
  async execute(ctx, args) {
    const q = `%${String(args.query ?? "").replace(/[%_]/g, "")}%`;
    const rows = db
      .prepare("SELECT content, created_at FROM memories WHERE bot_id=? AND content LIKE ? ORDER BY created_at DESC LIMIT 10")
      .all(ctx.bot.id, q) as { content: string; created_at: number }[];
    return { matches: rows.length, memories: rows };
  },
});

export function slugDir(name: string): string {
  return name.toLowerCase().replace(/[^가-힣a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "default";
}
