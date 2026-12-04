#!/usr/bin/env node
/**
 * Create a self-contained OpenBot backup archive (.tar.gz): an atomic SQLite snapshot, the
 * credential encryption key (.secret, unless --no-secret), and every other entry of the data
 * directory (workspaces, skills, memory, media, knowledge sources, mcp-memory.json), except what
 * SKIPPED names.
 *
 * Usage:
 *   node scripts/backup.mjs [--data-dir ./data] [--out ./openbot-backup.tar.gz] [--no-secret]
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

function parseArgs(argv) {
  const out = {
    dataDir: process.env.OPENBOT_DATA_DIR || path.resolve(process.cwd(), "data"),
    outFile: "",
    includeSecret: true,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--data-dir" && argv[i + 1]) out.dataDir = path.resolve(argv[++i]);
    else if (a === "--out" && argv[i + 1]) out.outFile = path.resolve(argv[++i]);
    else if (a === "--no-secret") out.includeSecret = false;
    else if (a === "-h" || a === "--help") {
      console.log("Usage: node scripts/backup.mjs [--data-dir <dir>] [--out <file.tar.gz>] [--no-secret]");
      process.exit(0);
    }
  }
  if (!out.outFile) {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    out.outFile = path.join(out.dataDir, "backups", `openbot-full-${stamp}.tar.gz`);
  }
  return out;
}

const { dataDir, outFile, includeSecret } = parseArgs(process.argv.slice(2));

function stagingDir(dir) {
  fs.mkdirSync(path.join(dir, "backups"), { recursive: true });
  return fs.mkdtempSync(path.join(dir, "backups", ".stage-"));
}
const dbPath = path.join(dataDir, "openbot.db");
if (!fs.existsSync(dbPath)) {
  console.error(`openbot.db not found at ${dbPath}`);
  process.exit(1);
}

// Left out on purpose: the database and its journals (a snapshot goes in instead), the key (its own
// switch), earlier archives, pre-run workspace checkpoints, browser profiles (cookie jars, large,
// and torn while a browser is open), the access token, and the sandbox profiles (one per workspace
// on macOS, written on start).
// Measured 2026-12-03: a "full" archive used to copy four directories by name and lost the
// knowledge sources and the MCP memory file that the server keeps next to them.
const SKIPPED = new Set([
  "openbot.db", "openbot.db-wal", "openbot.db-shm", "openbot.db-journal",
  ".secret", "backups", "checkpoints", "browser-profiles", ".auth-token", "terminal-sandbox.sb",
]);
// the token also when OPENBOT_AUTH_TOKEN_FILE keeps it under another name
const skipped = (name) =>
  SKIPPED.has(name) || /^sandbox-[0-9a-f]{16}\.sb$/.test(name) ||
  (process.env.OPENBOT_AUTH_TOKEN_FILE && name === path.basename(process.env.OPENBOT_AUTH_TOKEN_FILE));

// Under backups/ on purpose: the staging copy holds the key and the database, and that is the one
// place in the data directory a command a bot runs cannot read. The system temp directory is shared.
const stage = stagingDir(dataDir);
try {
  const snapshotPath = path.join(stage, "openbot.db");
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    db.exec(`VACUUM INTO '${snapshotPath.replace(/'/g, "''")}'`);
  } finally {
    db.close();
  }

  const included = ["openbot.db"];
  let includesSecret = false;
  const secretSrc = path.join(dataDir, ".secret");
  if (includeSecret && fs.existsSync(secretSrc)) {
    fs.copyFileSync(secretSrc, path.join(stage, ".secret"));
    fs.chmodSync(path.join(stage, ".secret"), 0o600);
    included.push(".secret");
    includesSecret = true;
  }

  for (const name of fs.readdirSync(dataDir).sort()) {
    if (skipped(name)) continue;
    fs.cpSync(path.join(dataDir, name), path.join(stage, name), { recursive: true });
    included.push(name);
  }

  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  execFileSync("tar", ["-czf", outFile, "-C", stage, ...included], { stdio: "pipe" });
  const bytes = fs.statSync(outFile).size;
  console.log(JSON.stringify({ ok: true, archive: outFile, files: included, includesSecret, bytes }));
} finally {
  fs.rmSync(stage, { recursive: true, force: true });
}
