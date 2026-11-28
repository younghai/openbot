import fs from "node:fs";

import path from "node:path";
import { MEMORY_DIR } from "../config.js";
import { registerTool, safeWorkspacePath, ToolDenial } from "./gateway.js";
import { slugDir } from "./memoryTools.js";

/** ReMe-style memory layer: memories are plain Markdown files the bot (and the Files view) can read and edit. */
registerTool({
  name: "memory.write",
  description: "Create or update a Markdown memory file in your memory directory. Use for structured, durable knowledge (preferences, project facts, how-tos) rather than one-line facts.",
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "file name, e.g. 'project-openbot.md' (kept under your memory directory)" },
      content: { type: "string", description: "full Markdown content" },
    },
    required: ["path", "content"],
  },
  async execute(ctx, args) {
    const rel = String(args.path ?? "").replace(/^[/\\]+/, "");
    if (!rel || rel.includes("..")) throw new ToolDenial("invalid memory path");
    const dir = path.join(MEMORY_DIR, slugDir(ctx.bot.name));
    const file = safeWorkspacePath(dir, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, String(args.content ?? ""));
    return { ok: true, path: path.relative(MEMORY_DIR, file) };
  },
});

registerTool({
  name: "memory.read",
  description: "Read your Markdown memory files (list files with empty path).",
  parameters: {
    type: "object",
    properties: { path: { type: "string", description: "file name; omit to list files" } },
  },
  async execute(ctx, args) {
    const dir = path.join(MEMORY_DIR, slugDir(ctx.bot.name));
    const rel = String(args.path ?? "");
    if (!rel) {
      const list: string[] = [];
      const walk = (d: string, prefix: string): void => {
        for (const e of fs.readdirSync(d, { withFileTypes: true })) {
          if (e.name.startsWith(".")) continue;
          if (e.isDirectory()) walk(path.join(d, e.name), `${prefix}${e.name}/`);
          else list.push(prefix + e.name);
        }
      };
      walk(dir, "");
      return { files: list.slice(0, 200) };
    }
    if (rel.includes("..")) throw new ToolDenial("invalid memory path");
    const file = safeWorkspacePath(dir, rel);
    return { path: rel, content: fs.readFileSync(file, "utf8").slice(0, 20_000) };
  },
});
