import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { CommandResult, ComputerProvider } from "./index.js";
import { DATA_DIR } from "../config.js";

/**
 * Trusted local execution with read confinement (deepseek-bot confined-runner
 * pattern): every command runs with its workspace writable and the vault key, the
 * database, backups and the access token file unreadable. macOS gets that from
 * sandbox-exec with a denylist, Linux from Landlock (sandbox/landlock-exec.py),
 * which needs no privilege because a process may always restrict itself.
 * Escape hatch: OPENBOT_DISABLE_SANDBOX=1.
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

export function pythonBin(): string {
  try {
    return execFileSync("which", ["python3"], { encoding: "utf8" }).trim() || "python3";
  } catch {
    return "python3";
  }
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
    path.join(rdata, ".auth-token"),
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

/** Next to the compiled server in a checkout (`apps/server/sandbox`) and in the image (`/app/sandbox`). */
const LANDLOCK_HELPER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../sandbox/landlock-exec.py");

/** What a confined command may still reach under its home: the shell start-up files, and where
 *  pip, npm and version managers keep what they install for the user. Without the version
 *  managers, node or python itself lives in a directory the command cannot execute anything from
 *  (measured on a CI runner: every login shell printed "~/.nvm/nvm.sh: Permission denied"). */
const HOME_READ_FILES = [".profile", ".bashrc", ".bash_profile", ".bash_login", ".zshenv", ".zprofile", ".zshrc", ".zlogin", ".gitconfig", ".python_history"];
const HOME_WRITE_DIRS = [".local", ".cache", ".npm", ".yarn", ".pnpm", ".nvm", ".volta", ".nodenv", ".bun", ".deno", ".pyenv", ".rbenv", ".asdf"];
/** Kernel files tools read to count cores or read memory. The rest of /proc stays shut, which
 *  includes any process's `environ`. */
export const PROC_READ = ["/proc/cpuinfo", "/proc/meminfo", "/proc/stat", "/proc/uptime", "/proc/loadavg", "/proc/version", "/proc/sys"];

export interface LandlockRules {
  /** read and run programs from */
  roExec: string[];
  /** read files from */
  ro: string[];
  /** list the names in */
  list: string[];
  /** read, write, create and remove in */
  rw: string[];
}

/** A listed directory opens everything beneath it, so none of them may contain the data directory:
 *  with the data under /tmp (the unit tests do that), listing /tmp handed a command the vault key
 *  (measured on the CI runner, 2026-12-03). Home is listed for names only and stays. */
function notAboveDataDir(p: string): boolean {
  const data = resolvedDataDir();
  return p !== data && !data.startsWith(p + path.sep);
}

/** What a confined command may reach on Linux. Nothing under the data directory is on the list but its own workspace. */
export function landlockRules(workspaceDir: string, home: string = HOME): LandlockRules {
  const existing = (paths: string[]): string[] => paths.filter((p) => fs.existsSync(p) && notAboveDataDir(p));
  return {
    roExec: existing(["/usr", "/usr/local", "/bin", "/sbin", "/lib", "/lib64", "/etc", "/opt"]),
    ro: existing([...HOME_READ_FILES.map((n) => path.join(home, n)), ...PROC_READ]),
    list: [home],
    rw: existing([workspaceDir, "/tmp", "/var/tmp", "/dev", ...HOME_WRITE_DIRS.map((n) => path.join(home, n))]),
  };
}

export type Confinement = { kind: "seatbelt"; profile: string } | { kind: "landlock"; abi: number };
let landlock: Confinement | null | undefined;

/** What confines commands on this host, or null when nothing does. Linux is probed once per process. */
export function confinementKind(): Confinement | null {
  if (process.env.OPENBOT_DISABLE_SANDBOX === "1") return null;
  if (process.platform === "darwin") {
    const profile = ensureProfile();
    return profile ? { kind: "seatbelt", profile } : null;
  }
  if (process.platform !== "linux") return null;
  if (landlock === undefined) {
    landlock = null;
    if (fs.existsSync(LANDLOCK_HELPER)) {
      try {
        const out = execFileSync(pythonBin(), [LANDLOCK_HELPER, "--probe"], { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"] }).trim();
        if (/^[1-9]\d*$/.test(out)) landlock = { kind: "landlock", abi: Number(out) };
      } catch {
        // an older kernel, no python3, or a runtime that blocks the syscalls: nothing confines commands here
      }
    }
  }
  return landlock;
}

/** The argv that runs `argv` confined, by whichever mechanism this host has. */
export function confinedArgv(argv: string[], workspaceDir: string): string[] {
  const kind = confinementKind();
  if (kind?.kind === "seatbelt") return ["/usr/bin/sandbox-exec", "-f", kind.profile, ...argv];
  if (kind?.kind === "landlock") return [pythonBin(), LANDLOCK_HELPER, JSON.stringify(landlockRules(workspaceDir)), "--", ...argv];
  return argv;
}

export const localProvider: ComputerProvider = {
  kind: "local",
  async status() {
    const kind = confinementKind();
    const detail = !kind
      ? "trusted local computer (no read confinement on this host: commands can read the data directory; set OPENBOT_DISABLE_SANDBOX=0 or check the kernel)"
      : kind.kind === "seatbelt"
        ? `trusted local computer (read-confined: sandbox-exec denylist at ${kind.profile})`
        : `trusted local computer (read-confined: Landlock ABI ${kind.abi})`;
    return { available: true, detail };
  },
  run(_config, workspaceDir, command, timeoutMs) {
    return new Promise<CommandResult>((resolve) => {
      const [shellBin, shellFlag] = resolveShell();
      const argv = confinedArgv([shellBin, shellFlag, command], workspaceDir);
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
