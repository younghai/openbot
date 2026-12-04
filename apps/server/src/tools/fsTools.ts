import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { runOnComputer, workspaceFor, ensureWorkspace } from "../computers/index.js";
import { registerTool, safeWorkspacePath, retryHint } from "./gateway.js";
import { guardCommand } from "./commandGuard.js";

// ---------------------------------------------------------------- terminal + files (computer-scoped)

registerTool({
  name: "terminal.exec",
  description: "Run a shell command on the bot's computer inside its workspace directory. Returns stdout/stderr and exit code.",
  parameters: {
    type: "object",
    properties: {
      command: { type: "string", description: "shell command to execute" },
      timeoutMs: { type: "number", description: "timeout in milliseconds (max 120000, default 60000)" },
    },
    required: ["command"],
  },
  async execute(ctx, args) {
    const command = String(args.command ?? "");
    if (!command.trim()) throw new Error("command must not be empty");
    if (command.length > 8000) throw new Error("command too long");
    guardCommand(command);
    const timeout = Math.min(Number(args.timeoutMs ?? 60_000) || 60_000, 120_000);
    const result = await runOnComputer(ctx.computer, ctx.bot.id, command, timeout);
    const out = [result.stdout, result.stderr].filter(Boolean).join("\n").trim();
    return {
      exitCode: result.exitCode,
      stdout: result.stdout.slice(0, 20_000),
      stderr: result.stderr.slice(0, 20_000),
      timedOut: result.timedOut ?? false,
      ...(result.timedOut ? { hint: retryHint("TIMEOUT", "unsafe", "부분 실행 가능 — 상태 확인 후 재시도") } : {}),
      preview: out.slice(0, 2000) || "(no output)",
    };
  },
});

registerTool({
  name: "fs.list",
  description: "List files in a directory on the bot's computer (relative to its workspace).",
  parameters: {
    type: "object",
    properties: { path: { type: "string", description: "relative directory path, default '.'" } },
  },
  async execute(ctx, args) {
    const root = ensureWorkspace(workspaceFor(ctx.computer, ctx.bot.id));
    const dir = safeWorkspacePath(root, String(args.path ?? "."));
    // ".openbot_*" is the platform's own namespace (earlier versions left the interpreter's runner
    // there): neither listed nor meant to be edited by the model
    const entries = fs.readdirSync(dir, { withFileTypes: true }).filter((e) => !e.name.startsWith(".openbot_"));
    return {
      path: path.relative(root, dir) || ".",
      entries: entries.slice(0, 500).map((e) => ({ name: e.name, type: e.isDirectory() ? "dir" : "file" })),
    };
  },
});

registerTool({
  name: "fs.read",
  description: "Read a text file from the bot's computer workspace.",
  parameters: {
    type: "object",
    properties: { path: { type: "string", description: "relative file path" } },
    required: ["path"],
  },
  async execute(ctx, args) {
    const root = ensureWorkspace(workspaceFor(ctx.computer, ctx.bot.id));
    const file = safeWorkspacePath(root, String(args.path ?? ""));
    const stat = await fsp.stat(file).catch(() => null);
    if (!stat?.isFile()) throw new Error(`file not found: ${args.path}`);
    if (stat.size > 2_000_000) throw new Error(`file too large (${stat.size} bytes)`);
    const content = await fsp.readFile(file, "utf8");
    return { path: String(args.path), bytes: stat.size, content: content.slice(0, 100_000) };
  },
});

registerTool({
  name: "fs.write",
  description: "Write (or overwrite) a text file in the bot's computer workspace.",
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "relative file path" },
      content: { type: "string", description: "file contents" },
    },
    required: ["path", "content"],
  },
  async execute(ctx, args) {
    const root = ensureWorkspace(workspaceFor(ctx.computer, ctx.bot.id));
    const file = safeWorkspacePath(root, String(args.path ?? ""));
    await fsp.mkdir(path.dirname(file), { recursive: true });
    const content = String(args.content ?? "");
    if (content.length > 2_000_000) throw new Error("content too large");
    await fsp.writeFile(file, content, "utf8");
    return { path: String(args.path), bytes: Buffer.byteLength(content) };
  },
});
