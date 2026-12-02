#!/usr/bin/env node
/**
 * Create a self-contained OpenBot backup archive (.tar.gz) with an atomic SQLite snapshot,
 * the credential encryption key (.secret, unless --no-secret), and workspace/skill/memory/media dirs.
 *
 * Usage:
 *   node scripts/backup.mjs [--data-dir ./data] [--out ./openbot-backup.tar.gz] [--no-secret]
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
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
const dbPath = path.join(dataDir, "openbot.db");
if (!fs.existsSync(dbPath)) {
  console.error(`openbot.db not found at ${dbPath}`);
  process.exit(1);
}

const stage = fs.mkdtempSync(path.join(os.tmpdir(), "openbot-backup-stage-"));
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

  for (const sub of ["computers", "skills", "memory", "media"]) {
    const src = path.join(dataDir, sub);
    if (fs.existsSync(src)) {
      fs.cpSync(src, path.join(stage, sub), { recursive: true });
      included.push(sub);
    }
  }

  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  execFileSync("tar", ["-czf", outFile, "-C", stage, ...included], { stdio: "pipe" });
  const bytes = fs.statSync(outFile).size;
  console.log(JSON.stringify({ ok: true, archive: outFile, files: included, includesSecret, bytes }));
} finally {
  fs.rmSync(stage, { recursive: true, force: true });
}
