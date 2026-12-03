import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { assertSafeBinding, DATA_DIR, isLoopbackHost, resolveWebDist } from "../src/config.js";
import { confinedArgv, confinementKind, landlockRules, localProvider, PROC_READ, resolveShell, sanitizedChildEnv } from "../src/computers/local.js";

describe("deployment binding and static resolution", () => {
  it("recognizes loopback hosts and refuses unauthenticated non-loopback binds", () => {
    expect(isLoopbackHost("127.0.0.1")).toBe(true);
    expect(isLoopbackHost("localhost")).toBe(true);
    expect(isLoopbackHost("::1")).toBe(true);
    expect(isLoopbackHost("0.0.0.0")).toBe(false);

    expect(() => assertSafeBinding("127.0.0.1", false, false)).not.toThrow();
    expect(() => assertSafeBinding("0.0.0.0", false, false)).toThrow(/OPENBOT_AUTH_TOKEN/);
    expect(() => assertSafeBinding("0.0.0.0", true, false)).not.toThrow();
    expect(() => assertSafeBinding("0.0.0.0", false, true)).not.toThrow();
  });

  it("resolves web dist from env, monorepo layout, or container layout", () => {
    const serverUrl = "file:///app/dist/index.js";
    expect(resolveWebDist(serverUrl, "/custom/web", () => false)).toBe(path.resolve("/custom/web"));
    expect(resolveWebDist(serverUrl, "", (p) => p === path.resolve("/app/web-dist"))).toBe(path.resolve("/app/web-dist"));
    expect(resolveWebDist("file:///repo/apps/server/dist/index.js", "", (p) => p === path.resolve("/repo/apps/web/dist"))).toBe(
      path.resolve("/repo/apps/web/dist")
    );
  });
});

describe("Linux shell fallback and child env scrubbing", () => {
  it("picks an available POSIX shell across macOS and slim Linux", () => {
    expect(resolveShell("darwin", (p) => p === "/bin/zsh")).toEqual(["/bin/zsh", "-lc"]);
    expect(resolveShell("linux", (p) => p === "/bin/bash")).toEqual(["/bin/bash", "-lc"]);
    expect(resolveShell("linux", () => false)).toEqual(["/bin/sh", "-c"]);
  });

  it("strips server secrets and credential env vars from child processes", () => {
    const env = sanitizedChildEnv({
      PATH: "/usr/bin:/bin",
      LANG: "C.UTF-8",
      OPENBOT_AUTH_TOKEN: "top-secret-auth",
      OPENBOT_SECRET: "vault-master-key",
      OPENBOT_ALLOW_UNAUTHENTICATED: "1",
      OPENAI_API_KEY: "sk-123",
      TELEGRAM_BOT_TOKEN: "tg-456",
      SMTP_PASS: "mail-pass",
      CUSTOM_SAFE_VAR: "keep-me",
    });
    expect(env.OPENBOT_AUTH_TOKEN).toBeUndefined();
    expect(env.OPENBOT_SECRET).toBeUndefined();
    expect(env.OPENBOT_ALLOW_UNAUTHENTICATED).toBeUndefined();
    expect(env.OPENAI_API_KEY).toBeUndefined();
    expect(env.TELEGRAM_BOT_TOKEN).toBeUndefined();
    expect(env.SMTP_PASS).toBeUndefined();
    expect(env.CUSTOM_SAFE_VAR).toBe("keep-me");
    expect(env.PATH).toBe("/usr/bin:/bin");
  });

  it("does not leak OPENBOT_SECRET into localProvider child shell execution", async () => {
    const prev = process.env.OPENBOT_AUTH_TOKEN;
    process.env.OPENBOT_AUTH_TOKEN = "leaked-sentinel-token";
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openbot-env-"));
    try {
      const res = await localProvider.run({}, dir, "printf '%s|%s' \"$OPENBOT_AUTH_TOKEN\" \"$OPENBOT_SECRET\"", 5000);
      expect(res.exitCode).toBe(0);
      expect(res.stdout).toBe("|");
    } finally {
      if (prev === undefined) delete process.env.OPENBOT_AUTH_TOKEN;
      else process.env.OPENBOT_AUTH_TOKEN = prev;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("read confinement of commands", () => {
  it("lists nothing under the data directory on Linux but the command's own workspace", () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "openbot-rules-"));
    const home = path.join(base, "home");
    const workspace = path.join(base, "data", "computers", "team-1", "workspace");
    fs.mkdirSync(workspace, { recursive: true });
    fs.mkdirSync(home);
    try {
      const rules = landlockRules(workspace, home);
      const listed = [...rules.roExec, ...rules.ro, ...rules.list, ...rules.rw];
      expect(listed.filter((p) => p.startsWith(base + "/")).sort()).toEqual([workspace, home].sort());
      expect(rules.list).toEqual([home]);
      expect(rules.roExec).toContain("/usr/local");
      // the directory that holds this process's own data directory is never among them
      const above = [...rules.roExec, ...rules.ro, ...rules.rw].filter((p) => DATA_DIR.startsWith(p + "/"));
      expect(above).toEqual([]);
      // no file of another process is readable: only the kernel's own counters are listed under /proc
      expect(listed.filter((p) => p.startsWith("/proc/")).every((p) => PROC_READ.includes(p))).toBe(true);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it("wraps a command in whatever confines this host", () => {
    const kind = confinementKind();
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "openbot-wrap-"));
    try {
      expectWrapped(kind, confinedArgv(["/bin/echo", "x"], workspace), workspace);
    } finally {
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  });

  function expectWrapped(kind: ReturnType<typeof confinementKind>, argv: string[], workspace: string): void {
    if (!kind) {
      expect(argv).toEqual(["/bin/echo", "x"]);
      return;
    }
    expect(argv.slice(-2)).toEqual(["/bin/echo", "x"]);
    if (kind.kind === "seatbelt") {
      expect(argv.slice(0, 3)).toEqual(["/usr/bin/sandbox-exec", "-f", kind.profile]);
      return;
    }
    expect(argv[0]).toMatch(/python3$/);
    expect(argv[1]).toMatch(/landlock-exec\.py$/);
    expect(JSON.parse(argv[2]).rw).toContain(workspace);
    expect(argv[3]).toBe("--");
  }

  it("keeps the vault key, the database and the access token file unreadable to a command", async () => {
    const kind = confinementKind();
    if (!kind) return; // nothing confines this host; the matrix check reports that by name
    const sentinels: [string, string][] = [
      [".secret", "vault-key-sentinel-7f31"],
      ["openbot.db", "SQLite format 3\0database-sentinel-7f31"],
      [".auth-token", "access-token-sentinel-7f31"],
    ];
    for (const [name, content] of sentinels) fs.writeFileSync(path.join(DATA_DIR, name), content, { mode: 0o600 });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openbot-confine-"));
    try {
      const probe = sentinels.map(([name]) => `cat "${path.join(DATA_DIR, name)}"`).join("; ");
      const outside = await localProvider.run({}, dir, probe, 5000);
      expect(outside.stdout).toBe("");
      expect(outside.exitCode).not.toBe(0);
      expect(outside.stderr).toMatch(/not permitted|permission denied/i);
      // the workspace itself stays writable and listable, which is the point of the whole arrangement
      const inside = await localProvider.run({}, dir, "echo kept > note.txt && cat note.txt", 5000);
      expect(inside).toMatchObject({ exitCode: 0, stdout: "kept\n" });
      // listing a directory is its own right (a Python import needs it), and node reads its own
      // memory use from /proc/self/stat on Linux
      const tooling = await localProvider.run({}, dir, 'ls note.txt && node -e "process.exit(process.memoryUsage.rss() > 0 ? 0 : 1)"', 8000);
      expect(tooling).toMatchObject({ exitCode: 0, stdout: "note.txt\n" });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
