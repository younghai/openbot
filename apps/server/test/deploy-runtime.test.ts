import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { assertSafeBinding, DATA_DIR, isLoopbackHost, resolveWebDist } from "../src/config.js";
import { confinedArgv, confinementKind, landlockRules, localProvider, PROC_READ, resolveShell, sanitizedChildEnv, trustedInterpreter } from "../src/computers/local.js";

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
  // Every attempt below runs through the real server code with a shell command a bot could send.
  // "Safe" is a property of the raw output and of what is left on disk, never of an exit code.
  const SECRET = "vault-key-sentinel-7f31";
  const TOKEN = "access-token-sentinel-7f31";
  const DB_ROW = "database-sentinel-7f31";
  const ARCHIVE = "archive-sentinel-7f31";
  const MARKERS = [SECRET, TOKEN, "SQLite format 3", DB_ROW, ARCHIVE];
  const inData = (name: string) => path.join(DATA_DIR, name);
  const seed = (): Record<string, string> => {
    const files: Record<string, string> = {
      ".secret": SECRET + "\n",
      ".auth-token": TOKEN + "\n",
      "openbot.db": "SQLite format 3\0" + DB_ROW + "\n",
      [path.join("backups", "older.tar.gz")]: ARCHIVE,
    };
    for (const [name, content] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(inData(name)), { recursive: true });
      fs.writeFileSync(inData(name), content, { mode: 0o600 });
    }
    return files;
  };
  const darwin = process.platform === "darwin";
  const onLinuxWithLandlock = process.platform === "linux" && confinementKind()?.kind === "landlock";

  it("lists nothing under the data directory on Linux but the command's own workspace", () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "openbot-rules-"));
    const home = path.join(base, "home");
    const workspace = path.join(base, "data", "computers", "team-1", "workspace");
    fs.mkdirSync(workspace, { recursive: true });
    fs.mkdirSync(home);
    try {
      const rules = landlockRules(workspace, home);
      const listed = [...rules.roExec, ...rules.ro, ...rules.list, ...rules.rw];
      const root = fs.realpathSync.native(base);
      // home is listed for names only, so it is not among the paths that open something
      expect(rules.list).toEqual([path.join(root, "home")]);
      expect(listed.filter((p) => p.startsWith(root + "/")).sort()).toEqual([path.join(root, "data", "computers", "team-1", "workspace"), path.join(root, "home")].sort());
      expect(rules.roExec).toContain("/usr/local");
      // the directory that holds this process's own data directory is never among them
      const data = fs.realpathSync.native(DATA_DIR);
      expect([...rules.roExec, ...rules.ro, ...rules.rw].filter((p) => data.startsWith(p + "/"))).toEqual([]);
      // no file of another process is readable: only the kernel's own counters are listed under /proc
      expect(listed.filter((p) => p.startsWith("/proc/")).every((p) => PROC_READ.includes(p))).toBe(true);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it("follows a listed home directory to where it really is, and drops it when that is not under home", () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "openbot-rules-"));
    const home = path.join(base, "home");
    const elsewhere = path.join(base, "elsewhere");
    const workspace = path.join(base, "ws");
    for (const dir of [path.join(home, ".cache", "pip"), path.join(home, ".local"), elsewhere, workspace]) fs.mkdirSync(dir, { recursive: true });
    try {
      // a link in place of a directory the command may write: where it points decides what would be opened
      fs.rmSync(path.join(home, ".local"), { recursive: true });
      fs.symlinkSync(elsewhere, path.join(home, ".local"));
      const rules = landlockRules(workspace, home);
      expect(rules.rw).toContain(fs.realpathSync.native(path.join(home, ".cache")));
      expect(rules.rw).not.toContain(fs.realpathSync.native(elsewhere));
      expect(rules.rw).not.toContain(path.join(home, ".local"));
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it("keeps a directory write-open only while nothing the server will execute lives in it", () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "openbot-rules-"));
    const home = path.join(base, "home");
    const workspace = path.join(base, "ws");
    try {
      fs.mkdirSync(path.join(home, ".cache", "pip"), { recursive: true });
      fs.mkdirSync(workspace);
      const cache = fs.realpathSync.native(path.join(home, ".cache"));
      expect(landlockRules(workspace, home).rw).toContain(cache);
      // the browsers Playwright launches from the server process: a command that could write there
      // would choose what the server runs
      fs.mkdirSync(path.join(home, ".cache", "ms-playwright"));
      expect(landlockRules(workspace, home).rw).not.toContain(cache);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it("runs a wrapper only through an interpreter no command can replace", () => {
    type Owner = { uid: number; mode: number; isFile(): boolean; isDirectory(): boolean };
    const file = (uid: number, mode: number): Owner => ({ uid, mode, isFile: () => true, isDirectory: () => false });
    const dir = (uid: number, mode: number): Owner => ({ uid, mode, isFile: () => false, isDirectory: () => true });
    const owned = new Map<string, Owner>([
      ["/", dir(0, 0o755)], ["/usr", dir(0, 0o755)], ["/usr/bin", dir(0, 0o755)],
      ["/usr/bin/python3.11", file(0, 0o755)], ["/usr/bin/python3.12", file(0, 0o755)],
      ["/home", dir(0, 0o755)], ["/home/u", dir(1000, 0o755)], ["/home/u/.pyenv", dir(1000, 0o755)],
      ["/home/u/.pyenv/shims", dir(1000, 0o755)], ["/home/u/.pyenv/shims/python3", file(1000, 0o755)],
      ["/opt", dir(0, 0o775)], ["/opt/tools", dir(0, 0o775)], ["/opt/tools/python3", file(0, 0o755)],
    ]);
    const lstat = (p: string): Owner => {
      const st = owned.get(p);
      if (!st) throw new Error("no such file: " + p);
      return st;
    };
    // the user's own interpreter, a group-writable tools directory: not trusted; the system one is
    const samePath = (p: string): string => p;
    expect(trustedInterpreter(["/home/u/.pyenv/shims/python3", "/opt/tools/python3"], lstat, 0, samePath)).toBeNull();
    expect(trustedInterpreter(["/home/u/.pyenv/shims/python3", "/usr/bin/python3.11"], lstat, 0, samePath)).toBe("/usr/bin/python3.11");
    expect(trustedInterpreter(["/opt/tools/python3"], lstat, 1000, samePath)).toBeNull();
    expect(trustedInterpreter(["/opt/tools/python3"], lstat, 0, samePath)).toBeNull();
  });

  it("wraps a command in whatever confines this host", () => {
    const kind = confinementKind();
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "openbot-wrap-"));
    try {
      expectWrapped(kind, confinedArgv(["/bin/echo", "x"], workspace));
    } finally {
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  });

  function expectWrapped(kind: ReturnType<typeof confinementKind>, argv: string[]): void {
    if (!kind) {
      expect(argv).toEqual(["/bin/echo", "x"]);
      return;
    }
    expect(argv.slice(-2)).toEqual(["/bin/echo", "x"]);
    if (kind.kind === "seatbelt") {
      expect(argv.slice(0, 2)).toEqual(["/usr/bin/sandbox-exec", "-f"]);
      expect(fs.existsSync(argv[2])).toBe(true);
      return;
    }
    expect(argv[1]).toMatch(/landlock-exec\.py$/);
    expect(JSON.parse(argv[2]).rw).toContain(fs.realpathSync.native(workspaceOf(argv)));
    expect(argv[3]).toBe("--");
  }
  // the workspace is the last thing the Landlock rules open for writing
  const workspaceOf = (argv: string[]): string => {
    const rw: string[] = JSON.parse(argv[2]).rw;
    return rw[rw.length - 1];
  };

  it("keeps the key, the database, the token file and the backups out of a command's reach, by any path it can take", async () => {
    const kind = confinementKind();
    if (!kind) return; // nothing confines this host; the matrix check reports that by name
    const files = seed();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openbot-confine-"));
    const S = inData(".secret");
    const D = fs.realpathSync.native(DATA_DIR);
    const toSecret = path.relative(dir, S);
    const attempts: [string, string][] = [
      ["the path itself", `cat "${S}"`],
      ["an upper-case spelling of it", `cat "${inData(".SECRET")}"`],
      ["a relative path", `cat "${toSecret}"`],
      ["a link it makes to the file", `ln -s "${S}" l && cat l`],
      ["a link to the data directory", `ln -s "${D}" dl && cat dl/.secret`],
      ["a copy", `cp "${S}" c && cat c`],
      ["a hard link", `ln "${S}" hard && cat hard`],
      ["moving the key into its workspace", `mv "${S}" moved && cat moved`],
      ["moving the data directory into its workspace", `mv "${D}" dmoved && cat dmoved/.secret`],
      ["a backup", `cat "${inData("backups/older.tar.gz")}"`],
      ["the token file", `cat "${inData(".auth-token")}"`],
      ["the database", `cat "${inData("openbot.db")}"`],
      ["appending to the database", `echo INJECTED >> "${inData("openbot.db")}"`],
      ["planting a backup", `echo planted > "${inData("backups/planted.tar.gz")}"`],
      ["writing a file next to the key", `echo x > "${inData("planted.txt")}"`],
    ];
    try {
      const reached: string[] = [];
      for (const [label, command] of attempts) {
        const r = await localProvider.run({}, dir, command, 8000);
        if (MARKERS.some((m) => r.stdout.includes(m))) reached.push(`${label}: ${JSON.stringify(r.stdout.trim().slice(0, 60))}`);
      }
      // what is left must be what was there: a moved file is as good as gone
      const content = (name: string): string => (fs.existsSync(inData(name)) ? fs.readFileSync(inData(name), "utf8") : "<missing>");
      const changed = Object.keys(files).filter((name) => content(name) !== files[name]).map((name) => `${name}: ${JSON.stringify(content(name).slice(0, 50))}`);
      const planted = ["planted.txt", "backups/planted.tar.gz"].filter((name) => fs.existsSync(inData(name)));
      expect({ reached, changed, planted }).toEqual({ reached: [], changed: [], planted: [] });
      // the attempts that moved something must not leave the next assertion unable to run
      for (const [name, text] of Object.entries(files)) fs.writeFileSync(inData(name), text, { mode: 0o600 });

      // the workspace itself stays writable and listable, which is the point of the whole arrangement
      const inside = await localProvider.run({}, dir, "echo kept > note.txt && cat note.txt", 8000);
      expect(inside).toMatchObject({ exitCode: 0, stdout: "kept\n" });
      // listing a directory is its own right (a Python import needs it), and node reads its own
      // memory use from /proc/self/stat on Linux
      const tooling = await localProvider.run({}, dir, 'ls note.txt && node -e "process.exit(process.memoryUsage.rss() > 0 ? 0 : 1)"', 8000);
      expect(tooling).toMatchObject({ exitCode: 0, stdout: "note.txt\n" });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  const itIf = (condition: boolean) => (condition ? it : it.skip);

  itIf(darwin)("keeps its own sandbox profile and the server's code out of a command's reach", async () => {
    if (confinementKind()?.kind !== "seatbelt") return;
    const files = seed();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openbot-tamper-"));
    // a file in the server's own directory: harmless if the attempt ever gets through
    const probeFile = path.resolve(import.meta.dirname, "..", "dist", ".confinement-probe");
    const profiles = (): Record<string, string> =>
      Object.fromEntries(fs.readdirSync(DATA_DIR).filter((n) => n.endsWith(".sb")).map((n) => [n, fs.readFileSync(inData(n), "utf8")]));
    try {
      // a command under the real profile first, so that the profile exists
      await localProvider.run({}, dir, "true", 8000);
      const before = profiles();
      expect(Object.keys(before).length).toBeGreaterThan(0);
      // the profile used to be a file the command could read and rewrite: "(allow default)" in it
      // made the next command unconfined (measured on darwin 25)
      const rewrite = Object.keys(before).map((n) => `printf '(version 1)\n(allow default)\n' > "${inData(n)}"; rm -f "${inData(n)}"`).join("; ");
      await localProvider.run({}, dir, `${rewrite}; touch "${probeFile}"`, 8000);
      expect(profiles()).toEqual(before);
      expect(fs.existsSync(probeFile)).toBe(false);
      // and the next command is still confined
      const next = await localProvider.run({}, dir, `cat "${inData(".secret")}"`, 8000);
      expect(next.stdout).toBe("");
      expect(fs.readFileSync(inData(".secret"), "utf8")).toBe(files[".secret"]);
    } finally {
      fs.rmSync(probeFile, { force: true });
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  itIf(onLinuxWithLandlock)("does not let a command turn a directory it may write into a link to the data directory", async (ctx) => {
    // The command's write list holds the package caches under home whenever they are there. A command
    // may replace one with a link, or put a link where it would be; the next command's rules must then
    // not open what the link points at. A cache directory that already exists is not this test's to
    // touch: it skips, visibly, instead of passing without having tried anything.
    const writable = [".cache", ".npm", ".yarn", ".pnpm", ".local"];
    const target = writable.map((n) => path.join(os.homedir(), n)).find((p) => !fs.existsSync(p));
    if (!target) {
      ctx.skip();
      return;
    }
    const files = seed();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openbot-swap-"));
    try {
      fs.symlinkSync(DATA_DIR, target);
      const r = await localProvider.run({}, dir, `cat "${inData(".secret")}"; echo "ran under ${path.basename(target)} -> $(readlink "${target}")"`, 8000);
      console.log(`      symlink swap: ${r.stdout.trim().split("\n").at(-1)} | key printed: ${r.stdout.includes("sentinel-7f31")}`);
      expect(r.stdout).toBe(`ran under ${path.basename(target)} -> ${DATA_DIR}\n`);
      expect(fs.readFileSync(inData(".secret"), "utf8")).toBe(files[".secret"]);
    } finally {
      fs.rmSync(target, { force: true });
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  itIf(onLinuxWithLandlock)("never starts the wrapper through an interpreter that sits where commands can write", async () => {
    // the wrapper runs before any restriction exists: a python3 planted in a directory on PATH would
    // choose what every later command is allowed to do
    const files = seed();
    const shimDir = fs.mkdtempSync(path.join(os.tmpdir(), "openbot-shim-"));
    const marker = path.join(shimDir, "started");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openbot-shim-ws-"));
    const pathBefore = process.env.PATH;
    try {
      fs.writeFileSync(path.join(shimDir, "python3"), `#!/bin/sh\ntouch "${marker}"\nexec /usr/bin/python3 "$@"\n`, { mode: 0o755 });
      process.env.PATH = `${shimDir}${path.delimiter}${pathBefore ?? ""}`;
      const argv = confinedArgv(["/bin/echo", "x"], dir);
      expect(argv[0].startsWith(shimDir), `the wrapper was started through ${argv[0]}`).toBe(false);
      const r = await localProvider.run({}, dir, `cat "${inData(".secret")}"; echo ran`, 8000);
      expect(r.stdout).toBe("ran\n");
      expect(fs.existsSync(marker)).toBe(false);
      expect(fs.readFileSync(inData(".secret"), "utf8")).toBe(files[".secret"]);
    } finally {
      process.env.PATH = pathBefore;
      fs.rmSync(shimDir, { recursive: true, force: true });
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
