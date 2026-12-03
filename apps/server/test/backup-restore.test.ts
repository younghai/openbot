import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";

const REPO_ROOT = path.resolve(import.meta.dirname, "../../..");
const BACKUP_SCRIPT = path.join(REPO_ROOT, "scripts/backup.mjs");
const RESTORE_SCRIPT = path.join(REPO_ROOT, "scripts/restore.mjs");

function encryptWithSecret(plain: string, secret: string): string {
  const key = crypto.createHash("sha256").update(secret).digest();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const data = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return ["v1", iv.toString("base64"), tag.toString("base64"), data.toString("base64")].join(":");
}

function decryptWithSecret(enc: string, secret: string): string {
  const [, ivB64, tagB64, dataB64] = enc.split(":");
  const key = crypto.createHash("sha256").update(secret).digest();
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(ivB64, "base64"));
  decipher.setAuthTag(Buffer.from(tagB64, "base64"));
  return Buffer.concat([decipher.update(Buffer.from(dataB64, "base64")), decipher.final()]).toString("utf8");
}

describe("full backup and restore scripts", () => {
  it("backs up SQLite, .secret, and workspace files and restores them with intact decryption", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openbot-bak-test-"));
    try {
      const srcDir = path.join(tmp, "src-data");
      const dstDir = path.join(tmp, "dst-data");
      const archive = path.join(tmp, "backup.tar.gz");
      fs.mkdirSync(path.join(srcDir, "computers", "team-1"), { recursive: true });
      fs.mkdirSync(path.join(srcDir, "skills", "custom"), { recursive: true });
      fs.mkdirSync(path.join(srcDir, "knowledge", "conv-1"), { recursive: true });
      fs.mkdirSync(path.join(srcDir, "backups"), { recursive: true });

      const secret = "test-vault-secret-0123456789abcdef";
      fs.writeFileSync(path.join(srcDir, ".secret"), secret, { mode: 0o600 });
      fs.writeFileSync(path.join(srcDir, "computers", "team-1", "notes.txt"), "hello workspace");
      fs.writeFileSync(path.join(srcDir, "skills", "custom", "SKILL.md"), "# Custom");
      fs.writeFileSync(path.join(srcDir, "knowledge", "conv-1", "notes.md"), "knowledge source");
      fs.writeFileSync(path.join(srcDir, "mcp-memory.json"), '{"entities":[]}');
      // these stay out: an earlier archive, and the access token
      fs.writeFileSync(path.join(srcDir, "backups", "older.tar.gz"), "not really a tar");
      fs.writeFileSync(path.join(srcDir, ".auth-token"), "access-token-must-stay-behind", { mode: 0o600 });

      const db = new DatabaseSync(path.join(srcDir, "openbot.db"));
      db.exec("PRAGMA journal_mode=WAL; CREATE TABLE credentials (key TEXT PRIMARY KEY, value_enc TEXT NOT NULL);");
      const enc = encryptWithSecret("sk-roundtrip-secret-value", secret);
      db.prepare("INSERT INTO credentials (key, value_enc) VALUES (?, ?)").run("OPENAI_API_KEY", enc);
      db.close();

      const bakOut = JSON.parse(
        execFileSync(process.execPath, [BACKUP_SCRIPT, "--data-dir", srcDir, "--out", archive], { encoding: "utf8" })
      ) as { ok: boolean; includesSecret: boolean; files: string[] };
      expect(bakOut.ok).toBe(true);
      expect(bakOut.includesSecret).toBe(true);
      expect(bakOut.files).toEqual(
        expect.arrayContaining(["openbot.db", ".secret", "computers", "skills", "knowledge", "mcp-memory.json"])
      );
      for (const name of ["backups", ".auth-token", "openbot.db-wal", "openbot.db-shm"]) {
        expect(bakOut.files).not.toContain(name);
      }

      const resOut = JSON.parse(
        execFileSync(process.execPath, [RESTORE_SCRIPT, "--archive", archive, "--data-dir", dstDir], { encoding: "utf8" })
      ) as { ok: boolean; integrityCheck: string; hasSecret: boolean };
      expect(resOut.ok).toBe(true);
      expect(resOut.integrityCheck).toBe("ok");
      expect(resOut.hasSecret).toBe(true);

      // Refuses overwrite without --force
      expect(() =>
        execFileSync(process.execPath, [RESTORE_SCRIPT, "--archive", archive, "--data-dir", dstDir], { stdio: "pipe" })
      ).toThrow();

      // Verify restored DB decrypts using restored .secret and workspace file is intact
      const restoredSecret = fs.readFileSync(path.join(dstDir, ".secret"), "utf8").trim();
      const rdb = new DatabaseSync(path.join(dstDir, "openbot.db"), { readOnly: true });
      const row = rdb.prepare("SELECT value_enc FROM credentials WHERE key=?").get("OPENAI_API_KEY") as { value_enc: string };
      rdb.close();
      expect(decryptWithSecret(row.value_enc, restoredSecret)).toBe("sk-roundtrip-secret-value");
      expect(fs.readFileSync(path.join(dstDir, "computers", "team-1", "notes.txt"), "utf8")).toBe("hello workspace");
      expect(fs.readFileSync(path.join(dstDir, "knowledge", "conv-1", "notes.md"), "utf8")).toBe("knowledge source");
      expect(fs.readFileSync(path.join(dstDir, "mcp-memory.json"), "utf8")).toBe('{"entities":[]}');
      expect(fs.existsSync(path.join(dstDir, ".auth-token"))).toBe(false);
      // restore stages under backups/ and leaves the empty directory; the archived one is not restored into it
      expect(fs.readdirSync(path.join(dstDir, "backups"))).toEqual([]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
