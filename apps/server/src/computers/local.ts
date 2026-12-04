import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { CommandResult, ComputerProvider } from "./index.js";
import { DATA_DIR } from "../config.js";

/**
 * Trusted local execution with read confinement: every command runs with its own workspace
 * writable and the server's data out of reach — the vault key, the database, backups and the
 * access token file — and with the home's key directories closed. macOS gets that from a
 * sandbox-exec profile written per command, Linux from Landlock (sandbox/landlock-exec.py),
 * which needs no privilege because a process may always restrict itself. Both work as allowlists
 * in effect: what is not listed is closed, for reading and for writing alike.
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

function resolved(p: string): string {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return path.resolve(p);
  }
}
const dataDir = (): string => resolved(DATA_DIR);
const isUnder = (child: string, parent: string): boolean => child === parent || child.startsWith(parent + path.sep);

// ---------------------------------------------------------------- macOS: sandbox-exec

/** Key directories under home: closed to commands altogether, for reading and for writing. */
const HOME_SECRET_DIRS = [".ssh", ".gnupg", ".aws", ".agents", ".zcode", ".codex", ".kube"];
/** Where this server's own code is. A command must not edit what the server will run. */
const SERVER_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const MONOREPO_NODE_MODULES = path.resolve(SERVER_DIR, "../../node_modules");
/** Playwright launches these browsers from the server process. */
const playwrightBrowsers = (): string => process.env.PLAYWRIGHT_BROWSERS_PATH || path.join(HOME, "Library", "Caches", "ms-playwright");

/**
 * The profile of one command. The server's data and the home's key directories are closed to
 * reading and writing; the command's own workspace is opened after the data deny, because a later
 * rule wins. Read-only denies were not enough: a command moved the key into its workspace and read
 * it there, moved the whole data directory, appended to the database, and rewrote the one shared
 * profile to "(allow default)" (all measured on darwin 25, 2026-12-04). The profile is therefore
 * written per workspace, under the data directory where no command can reach it.
 */
function sandboxProfile(workspaceDir: string): string {
  const esc = (p: string) => p.replace(/[.\\^$*+?()[\]{}|]/g, "\\$&");
  const under = (p: string) => `^${esc(p)}(/|$)`;
  const existing = (paths: string[]): string[] => paths.filter((p) => fs.existsSync(p)).map((p) => resolved(p));
  const lines = ["(version 1)", "(allow default)"];
  for (const p of existing([...HOME_SECRET_DIRS.map((n) => path.join(HOME, n)), DATA_DIR])) {
    lines.push(`(deny file-read* file-write* (regex #"${under(p)}"))`);
  }
  for (const p of existing([SERVER_DIR, MONOREPO_NODE_MODULES, playwrightBrowsers()])) {
    lines.push(`(deny file-write* (regex #"${under(p)}"))`);
  }
  lines.push(`(allow file-read* file-write* (regex #"${under(resolved(workspaceDir))}"))`);
  return lines.join("\n") + "\n";
}

const profiles = new Map<string, string>();

/** The sandbox-exec profile for a workspace. Null when it cannot be written: the command then does not run. */
export function ensureProfile(workspaceDir: string): string | null {
  if (process.platform !== "darwin") return null;
  if (process.env.OPENBOT_DISABLE_SANDBOX === "1") return null;
  const key = path.resolve(workspaceDir);
  const text = sandboxProfile(key);
  const file = profiles.get(key) ?? path.join(DATA_DIR, `sandbox-${crypto.createHash("sha256").update(key).digest("hex").slice(0, 16)}.sb`);
  try {
    // read back every time: the profile is what stands between a command and the data directory
    if (!fs.existsSync(file) || fs.readFileSync(file, "utf8") !== text) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      fs.writeFileSync(file, text, { mode: 0o600 });
    }
  } catch {
    return null;
  }
  profiles.set(key, file);
  return file;
}

// ---------------------------------------------------------------- Linux: Landlock

/** Next to the compiled server in a checkout (`apps/server/sandbox`) and in the image (`/app/sandbox`). */
const LANDLOCK_HELPER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../sandbox/landlock-exec.py");

const SYSTEM_EXEC = ["/usr", "/usr/local", "/bin", "/sbin", "/lib", "/lib64", "/etc", "/opt"];
const SYSTEM_WRITE = ["/tmp", "/var/tmp", "/dev"];
/** Shell start-up files a confined command may still read under its home. The rest of home is names only. */
const HOME_READ_FILES = [".profile", ".bashrc", ".bash_profile", ".bash_login", ".zshenv", ".zprofile", ".zshrc", ".zlogin", ".gitconfig", ".python_history"];
/** Where pip, npm and build tools keep what they install and cache for the user. */
const HOME_WRITE_DIRS = [".local", ".npm", ".yarn", ".pnpm"];
/** Version managers hold executables: a command runs them and never replaces them. Without them node or
 *  python itself can live where the command may not execute anything (measured on a CI runner:
 *  every login shell printed "~/.nvm/nvm.sh: Permission denied"). */
const HOME_EXEC_DIRS = [".nvm", ".volta", ".nodenv", ".bun", ".deno", ".pyenv", ".rbenv", ".asdf"];
/** Kernel files tools read to count cores or read memory. The rest of /proc stays shut, which
 *  includes any process's `environ`. */
export const PROC_READ = ["/proc/cpuinfo", "/proc/meminfo", "/proc/stat", "/proc/uptime", "/proc/loadavg", "/proc/version", "/proc/sys"];

/** The cache directory, or the parts of it a command may still write: the browsers Playwright launches
 *  from the server process must stay read-only to commands, or a command chooses what the server runs. */
function cacheDirs(homeDir: string): string[] {
  const cache = path.join(homeDir, ".cache");
  if (!fs.existsSync(cache)) return [];
  const browsers = process.env.PLAYWRIGHT_BROWSERS_PATH || path.join(cache, "ms-playwright");
  if (!fs.existsSync(browsers)) return [cache];
  return fs.readdirSync(cache).filter((name) => name !== "ms-playwright").map((name) => path.join(cache, name));
}

export interface LandlockRules {
  /** read, list and run programs from */
  roExec: string[];
  /** read files and list directories from */
  ro: string[];
  /** list the names in */
  list: string[];
  /** read, write, create and remove in */
  rw: string[];
}

/**
 * What a confined command may reach on Linux. Every path is given as the kernel will open it: a
 * symlink on the list is followed here, in the server, because the wrapper binds its rule to
 * whatever it opens — a command that replaced one of its own directories with a link would
 * otherwise choose what the next command is allowed. Nothing that contains the data directory is
 * listed (with the data under /tmp, listing /tmp handed a command the vault key: measured on a
 * CI runner), and nothing taken from home is listed once it leads outside home.
 */
export function landlockRules(workspaceDir: string, home: string = HOME): LandlockRules {
  const homeDir = resolved(home);
  const data = dataDir();
  /** The path as it will be opened, when it is there and does not open the data directory. */
  const real = (p: string): string | null => {
    try {
      const opened = fs.realpathSync.native(p);
      // anything that contains the data directory would open all of it
      return isUnder(data, opened) ? null : opened;
    } catch {
      return null;
    }
  };
  const existing = (paths: string[]): string[] => paths.flatMap((p) => real(p) ?? []);
  const inHome = (name: string): string[] => {
    const opened = real(path.join(homeDir, name));
    return opened && isUnder(opened, homeDir) ? [opened] : [];
  };
  return {
    roExec: [...existing(SYSTEM_EXEC), ...HOME_EXEC_DIRS.flatMap(inHome)],
    ro: [...HOME_READ_FILES.flatMap(inHome), ...existing(PROC_READ)],
    list: inHome(""),
    rw: [...existing([workspaceDir, ...SYSTEM_WRITE, ...cacheDirs(homeDir)]), ...HOME_WRITE_DIRS.flatMap(inHome)],
  };
}

export interface FileOwner { uid: number; mode: number; isFile(): boolean; isDirectory(): boolean }

/**
 * The interpreter that starts the wrapper runs before anything is restricted, so it has to be one
 * no command can replace: owned by root, in directories only root can write, not writable by
 * others. Which python3 comes first on PATH says nothing — a pyenv shim or ~/.local/bin/python3
 * sits in a directory the commands themselves can write.
 */
export function trustedInterpreter(
  candidates: string[],
  lstat: (p: string) => FileOwner = (p) => fs.lstatSync(p),
  owner = 0,
  realpath: (p: string) => string = (p) => fs.realpathSync.native(p)
): string | null {
  for (const candidate of candidates) {
    let opened: string;
    try {
      opened = realpath(candidate);
    } catch {
      continue;
    }
    const chain: string[] = [];
    for (const part of opened.split(path.sep).filter(Boolean)) chain.push(chain.length ? path.join(chain[chain.length - 1], part) : path.sep + part);
    chain.unshift(path.sep);
    try {
      const stats = chain.map((p) => lstat(p));
      const last = stats[stats.length - 1];
      if (last.isFile() && stats.slice(0, -1).every((st) => st.isDirectory()) && stats.every((st) => st.uid === owner && (st.mode & 0o022) === 0)) {
        return opened;
      }
    } catch {
      // not there, or not lookable: not trusted
    }
  }
  return null;
}

/** The user's own python3 first when it is trusted, then the system's fixed names, newest version first. */
function pythonCandidates(): string[] {
  const candidates = [pythonBin(), "/usr/bin/python3", "/bin/python3", "/usr/local/bin/python3"];
  try {
    candidates.push(...fs.readdirSync("/usr/bin").filter((n) => /^python3\.\d+$/.test(n)).sort().reverse().map((n) => path.join("/usr/bin", n)));
  } catch {
    // no /usr/bin to list: the fixed names above still stand
  }
  return candidates;
}

export type Confinement = { kind: "seatbelt" } | { kind: "landlock"; abi: number };
let landlock: Confinement | null | undefined;

/** What confines commands on this host, or null when nothing does. Linux is probed once per process. */
export function confinementKind(): Confinement | null {
  if (process.env.OPENBOT_DISABLE_SANDBOX === "1") return null;
  if (process.platform === "darwin") return { kind: "seatbelt" };
  if (process.platform !== "linux") return null;
  if (landlock === undefined) {
    landlock = null;
    const interpreter = trustedInterpreter(pythonCandidates());
    if (interpreter && fs.existsSync(LANDLOCK_HELPER)) {
      try {
        const out = execFileSync(interpreter, [LANDLOCK_HELPER, "--probe"], { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"] }).trim();
        if (/^[1-9]\d*$/.test(out)) landlock = { kind: "landlock", abi: Number(out) };
      } catch {
        // a runtime that blocks the syscalls: nothing confines commands here
      }
    }
  }
  return landlock;
}

/**
 * The argv that runs `argv` confined, by whichever mechanism this host has. Where nothing can
 * confine, argv is returned as it is and the provider's status says so. Where something can and
 * cannot be set up, this throws: the command then does not run at all.
 */
export function confinedArgv(argv: string[], workspaceDir: string): string[] {
  const kind = confinementKind();
  if (kind?.kind === "seatbelt") {
    const profile = ensureProfile(workspaceDir);
    if (!profile) throw new Error("the sandbox profile could not be written, so the command was not run");
    return ["/usr/bin/sandbox-exec", "-f", profile, ...argv];
  }
  if (kind?.kind === "landlock") {
    const interpreter = trustedInterpreter(pythonCandidates());
    if (!interpreter) throw new Error("no python3 outside the commands' reach starts the confinement, so the command was not run");
    return [interpreter, LANDLOCK_HELPER, JSON.stringify(landlockRules(workspaceDir)), "--", ...argv];
  }
  return argv;
}

export const localProvider: ComputerProvider = {
  kind: "local",
  async status() {
    const kind = confinementKind();
    const detail = !kind
      ? "trusted local computer (no read confinement on this host: commands can read the data directory; set OPENBOT_DISABLE_SANDBOX=0 or check the kernel)"
      : kind.kind === "seatbelt"
        ? "trusted local computer (read-confined: sandbox-exec, one profile per workspace)"
        : `trusted local computer (read-confined: Landlock ABI ${kind.abi})`;
    return { available: true, detail };
  },
  run(_config, workspaceDir, command, timeoutMs) {
    return new Promise<CommandResult>((resolve) => {
      let argv: string[];
      try {
        const [shellBin, shellFlag] = resolveShell();
        argv = confinedArgv([shellBin, shellFlag, command], workspaceDir);
      } catch (err) {
        // fail closed: a command that cannot be confined does not run
        resolve({ stdout: "", stderr: err instanceof Error ? err.message : String(err), exitCode: 1 });
        return;
      }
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
