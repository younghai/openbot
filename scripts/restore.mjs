#!/usr/bin/env node
/**
 * Restore an OpenBot backup archive created by scripts/backup.mjs into a target data directory
 * and verify SQLite integrity before finishing.
 *
 * Usage:
 *   node scripts/restore.mjs --archive <file.tar.gz> --data-dir <dir> [--force]
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

function parseArgs(argv) {
  const out = { archive: "", dataDir: "", force: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--archive" && argv[i + 1]) out.archive = path.resolve(argv[++i]);
    else if (a === "--data-dir" && argv[i + 1]) out.dataDir = path.resolve(argv[++i]);
    else if (a === "--force") out.force = true;
    else if (a === "-h" || a === "--help") {
      console.log("Usage: node scripts/restore.mjs --archive <file.tar.gz> --data-dir <dir> [--force]");
      process.exit(0);
    }
  }
  return out;
}

const { archive, dataDir, force } = parseArgs(process.argv.slice(2));
if (!archive || !dataDir) {
  console.error("Both --archive and --data-dir are required.");
  process.exit(1);
}
if (!fs.existsSync(archive)) {
  console.error(`Archive not found: ${archive}`);
  process.exit(1);
}

const targetDb = path.join(dataDir, "openbot.db");
if (fs.existsSync(targetDb) && !force) {
  console.error(`Refusing to overwrite existing ${targetDb}. Stop OpenBot and pass --force to overwrite.`);
  process.exit(1);
}

// Under backups/ on purpose, like the backup's staging copy: the archive holds the key and the
// database, and the system temp directory is shared with every command a bot runs.
const stageDir = path.join(dataDir, "backups");
fs.mkdirSync(stageDir, { recursive: true });
const stage = fs.mkdtempSync(path.join(stageDir, ".stage-"));
try {
  execFileSync("tar", ["-xzf", archive, "-C", stage], { stdio: "pipe" });
  const stagedDb = path.join(stage, "openbot.db");
  if (!fs.existsSync(stagedDb)) {
    console.error("Archive does not contain openbot.db");
    process.exit(1);
  }

  let integrityCheck = "unknown";
  const db = new DatabaseSync(stagedDb, { readOnly: true });
  try {
    const row = db.prepare("PRAGMA integrity_check").get();
    integrityCheck = String(row?.integrity_check ?? "failed");
  } finally {
    db.close();
  }
  if (integrityCheck !== "ok") {
    console.error(`Backup database failed integrity_check: ${integrityCheck}`);
    process.exit(1);
  }

  fs.mkdirSync(dataDir, { recursive: true });
  // Remove stale WAL/SHM files when overwriting so SQLite reads the restored snapshot cleanly.
  for (const suffix of ["-wal", "-shm"]) {
    fs.rmSync(`${targetDb}${suffix}`, { force: true });
  }
  fs.copyFileSync(stagedDb, targetDb);

  let hasSecret = false;
  const stagedSecret = path.join(stage, ".secret");
  if (fs.existsSync(stagedSecret)) {
    const destSecret = path.join(dataDir, ".secret");
    fs.copyFileSync(stagedSecret, destSecret);
    fs.chmodSync(destSecret, 0o600);
    hasSecret = true;
  }

  // Each archived entry replaces its counterpart whole. `backups` is never touched: the archive
  // being restored often sits in it.
  for (const name of fs.readdirSync(stage).sort()) {
    if (name === "openbot.db" || name === ".secret" || name === "backups") continue;
    const dest = path.join(dataDir, name);
    fs.rmSync(dest, { recursive: true, force: true });
    fs.cpSync(path.join(stage, name), dest, { recursive: true });
  }

  console.log(JSON.stringify({ ok: true, dataDir, integrityCheck, hasSecret }));
} finally {
  fs.rmSync(stage, { recursive: true, force: true });
}
