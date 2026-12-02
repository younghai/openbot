import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { CommandResult, ComputerProvider } from "./index.js";
import { DATA_DIR } from "../config.js";

/**
 * Trusted local execution with read confinement (deepseek-bot confined-runner
 * pattern): on macOS every command runs under sandbox-exec with a denylist —
 * the workspace stays writable but credential homes, the vault secret, the
 * database and backups are unreadable. Escape hatch: OPENBOT_DISABLE_SANDBOX=1.
 */

const HOME = os.homedir();
const SENSITIVE_ENV_RE = /(?:^|_)(?:TOKEN|SECRET|API_KEY|PASSWORD|PASS)$/;
const SENSITIVE_ENV_KEYS = new Set(["OPENBOT_AUTH_TOKEN", "OPENBOT_SECRET", "OPENBOT_ALLOW_UNAUTHENTICATED"]);

/** Strip server secrets and credentials before spawning bot-controlled child processes. */
export function sanitizedChildEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  extra: Record<string, string> = {}
): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(baseEnv)) {
    if (v === undefined) continue;
    if (SENSITIVE_ENV_KEYS.has(k) || SENSITIVE_ENV_RE.test(k)) continue;
    clean[k] = v;
  }
  return {
    ...clean,
    HOME,
    PATH: baseEnv.PATH || "/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
    ...extra,
  };
}

/** Pick an available POSIX shell so local execution works on both macOS and Linux/containers. */
export function resolveShell(
  platform: NodeJS.Platform = process.platform,
  exists: (p: string) => boolean = fs.existsSync
): [string, string] {
  if (platform === "darwin" && exists("/bin/zsh")) return ["/bin/zsh", "-lc"];
  if (exists("/bin/bash")) return ["/bin/bash", "-lc"];
  return ["/bin/sh", "-c"];
}

function resolvedDataDir(): string {
  try {
    return fs.realpathSync(DATA_DIR);
  } catch {
    return path.resolve(DATA_DIR);
  }
}

function denyRegexSources(): string[] {
  // all denies as regex — measured on darwin 25: subpath-based file-read* denies
  // do not take effect while regex denies do (openbot.db subpath test failed,
  // regex test passed; see matrix "terminal read confinement")
  // realpath is required: sandbox-exec evaluates the RESOLVED path, so /var
  // firmlinks (/var -> /private/var) never match a literal /var/... regex
  // (measured — matrix tmpdir lived under /var/folders).
  const rdata = resolvedDataDir();
  const denyPrefixes = [
    path.join(HOME, ".ssh"),
    path.join(HOME, ".gnupg"),
    path.join(HOME, ".aws"),
    path.join(HOME, ".agents"),
    path.join(HOME, ".zcode"),
    path.join(HOME, ".codex"),
    path.join(HOME, ".kube"),
    path.join(rdata, ".secret"),
    path.join(rdata, "backups"),
    path.join(rdata, "checkpoints"),
    path.join(rdata, "openbot.db"),
  ];
  return denyPrefixes.map((p) =>
    "^" + p.replace(/[.\\^$*+?()[\]{}|]/g, "\\$&") + "(-wal|-shm|/|$)"
  );
}

let profilePath: string | null = null;

/** sandbox-exec 프로파일 경로 (python REPL 등 장기 프로세스 재사용). 없으면 null = 비활성. */
export function ensureProfile(): string | null {
  if (process.platform !== "darwin") return null;
  if (process.env.OPENBOT_DISABLE_SANDBOX === "1") return null;
  if (profilePath && fs.existsSync(profilePath) && fs.existsSync(path.join(resolvedDataDir(), "terminal-sandbox.sb")) === false) profilePath = null;
  if (profilePath && fs.existsSync(profilePath)) return profilePath;
  try {
    const lines = ["(version 1)", "(allow default)"];
    for (const src of denyRegexSources()) lines.push(`(deny file-read* (regex #"${src}"))`);
    profilePath = path.join(DATA_DIR, "terminal-sandbox.sb");
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(profilePath, lines.join("\n") + "\n");
    return profilePath;
  } catch {
    return null;
  }
}

export const localProvider: ComputerProvider = {
  kind: "local",
  async status() {
    const sb = ensureProfile();
    return { available: true, detail: sb ? `trusted local computer (read-confined: sandbox-exec denylist at ${sb})` : "trusted local computer (sandbox disabled)" };
  },
  run(_config, workspaceDir, command, timeoutMs) {
    return new Promise<CommandResult>((resolve) => {
      const sb = ensureProfile();
      const [shellBin, shellFlag] = resolveShell();
      const argv = sb ? ["/usr/bin/sandbox-exec", "-f", sb, shellBin, shellFlag, command] : [shellBin, shellFlag, command];
      const child = spawn(argv[0], argv.slice(1), {
        cwd: workspaceDir,
        env: sanitizedChildEnv(process.env),
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGKILL");
      }, timeoutMs);
      child.stdout.on("data", (chunk: Buffer) => {
        stdout += chunk.toString("utf8");
        if (stdout.length > 1_000_000) child.kill("SIGKILL");
      });
      child.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
        if (stderr.length > 1_000_000) child.kill("SIGKILL");
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        resolve({ stdout, stderr, exitCode: code ?? (timedOut ? 124 : 1), timedOut });
      });
      child.on("error", (err) => {
        clearTimeout(timer);
        resolve({ stdout, stderr: String(err), exitCode: 1 });
      });
    });
  },
};
