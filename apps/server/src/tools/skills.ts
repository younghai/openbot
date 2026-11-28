import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { SKILLS_DIR } from "../config.js";
import { registerTool } from "./gateway.js";

// ---------------------------------------------------------------- skills (SKILL.md library, openbot-compatible)

registerTool({
  name: "skills.list",
  description: "List installed skills (SKILL.md folders) the bot can read for instructions.",
  parameters: { type: "object", properties: {} },
  async execute() {
    const skills = listSkills();
    return { count: skills.length, skills };
  },
});

registerTool({
  name: "skills.read",
  description: "Read a skill's SKILL.md instructions by name.",
  parameters: {
    type: "object",
    properties: { name: { type: "string", description: "skill folder name" } },
    required: ["name"],
  },
  async execute(_ctx, args) {
    const name = String(args.name ?? "").replace(/[^a-zA-Z0-9._-]/g, "");
    const file = path.join(SKILLS_DIR, name, "SKILL.md");
    if (!fs.existsSync(file)) throw new Error(`skill '${name}' not found`);
    const content = await fsp.readFile(file, "utf8");
    return { name, content: content.slice(0, 30_000) };
  },
});

export function listSkills(): { name: string; description: string }[] {
  fs.mkdirSync(SKILLS_DIR, { recursive: true });
  const out: { name: string; description: string }[] = [];
  for (const entry of fs.readdirSync(SKILLS_DIR, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const file = path.join(SKILLS_DIR, entry.name, "SKILL.md");
    if (!fs.existsSync(file)) continue;
    const raw = fs.readFileSync(file, "utf8");
    const desc = raw.match(/^---[\s\S]*?description:\s*(.+)$/m)?.[1]?.trim() ?? "";
    out.push({ name: entry.name, description: desc });
  }
  return out;
}
