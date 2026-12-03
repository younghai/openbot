import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const VERSION = "0.1.0";
/** The zone cron routines fire in. The server's own clock, so the Routines page can say which one it is. */
export const TIMEZONE: string = Intl.DateTimeFormat().resolvedOptions().timeZone;
export const PORT = Number(process.env.OPENBOT_PORT || 8940);
export const HOST = (process.env.OPENBOT_HOST || "127.0.0.1").trim();
export const ALLOW_UNAUTHENTICATED_PUBLIC = process.env.OPENBOT_ALLOW_UNAUTHENTICATED === "1";

export function isLoopbackHost(host: string): boolean {
  const h = host.trim().toLowerCase();
  return h === "127.0.0.1" || h === "localhost" || h === "::1" || h === "[::1]";
}

export function assertSafeBinding(host: string, authEnabled: boolean, allowUnauthenticated = false): void {
  if (isLoopbackHost(host) || authEnabled || allowUnauthenticated) return;
  throw new Error(
    `Refusing to bind ${host} without OPENBOT_AUTH_TOKEN. Set OPENBOT_AUTH_TOKEN for remote/VPS access, bind 127.0.0.1 for local use, or set OPENBOT_ALLOW_UNAUTHENTICATED=1 to override intentionally.`
  );
}

export function resolveWebDist(
  serverFileUrl: string,
  envDist: string | undefined = process.env.OPENBOT_WEB_DIST,
  exists: (p: string) => boolean = fs.existsSync
): string {
  if (envDist?.trim()) return path.resolve(envDist.trim());
  const dir = path.dirname(fileURLToPath(serverFileUrl));
  const monorepoDist = path.resolve(dir, "../../web/dist");
  if (exists(monorepoDist)) return monorepoDist;
  const containerDist = path.resolve(dir, "../web-dist");
  if (exists(containerDist)) return containerDist;
  return monorepoDist;
}

function repoRoot(): string {
  // server runs from apps/server; data lives at repo root /data
  const fromEnv = process.env.OPENBOT_DATA_DIR;
  if (fromEnv) return path.resolve(fromEnv);
  // A unit test must not land here: this is the person's database. test/setup.ts names a directory
  // of its own for every test file. A test that loaded the database without one used to run the
  // schema statements of the day in data/openbot.db on every `pnpm test:unit` (measured: a column
  // a later commit dropped is still in that database).
  if (process.env.VITEST) {
    throw new Error("OPENBOT_DATA_DIR is not set: a unit test must not open the repository's data directory (apps/server/test/setup.ts names one)");
  }
  return path.resolve(process.cwd(), "../../data");
}

export const DATA_DIR = repoRoot();
export const DB_PATH = path.join(DATA_DIR, "openbot.db");
export const COMPUTERS_DIR = path.join(DATA_DIR, "computers");
export const SKILLS_DIR = path.join(DATA_DIR, "skills");
export const MEMORY_DIR = path.join(DATA_DIR, "memory");
export const MEDIA_DIR = path.join(DATA_DIR, "media");
export const SECRET_PATH = path.join(DATA_DIR, ".secret");

/**
 * 접근 토큰 (LAN/VPS 노출용). 설정하면 모든 /api와 WS가 Bearer 토큰을 요구한다.
 * 미설정 = 로컬 개방 (기본 바인딩 127.0.0.1이 이미 보호).
 */
export const AUTH_TOKEN = process.env.OPENBOT_AUTH_TOKEN?.trim() || "";

export function ensureDirs(): void {
  for (const dir of [DATA_DIR, COMPUTERS_DIR, SKILLS_DIR, MEDIA_DIR]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  fs.mkdirSync(MEMORY_DIR, { recursive: true });
}

/** Per-install secret used to encrypt stored credentials. Env override for server farms. */
export function getSecret(): string {
  if (process.env.OPENBOT_SECRET) return process.env.OPENBOT_SECRET;
  if (fs.existsSync(SECRET_PATH)) return fs.readFileSync(SECRET_PATH, "utf8").trim();
  const secret = crypto.randomUUID() + crypto.randomUUID();
  fs.writeFileSync(SECRET_PATH, secret, { mode: 0o600 });
  return secret;
}
