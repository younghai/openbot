import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { assertSafeBinding, isLoopbackHost, resolveWebDist } from "../src/config.js";
import { localProvider, resolveShell, sanitizedChildEnv } from "../src/computers/local.js";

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
