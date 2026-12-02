import type { Context, Next } from "hono";
import { timingSafeEqual } from "node:crypto";
import { AUTH_TOKEN } from "./config.js";

/**
 * 접근 토큰 인증. OPENBOT_AUTH_TOKEN이 설정된 경우 모든 /api/* (health 제외)와
 * WS 업그레이드가 `Authorization: Bearer <token>` (또는 WS·미디어·파일 다운로드는 ?token=)을 요구한다.
 * 토큰이 없는 로컬 실행은 완전 개방 — 기본 바인딩이 127.0.0.1이므로 안전하다.
 */

export const AUTH_ENABLED = AUTH_TOKEN.length > 0;

/** Only media and file-download endpoints allow ?token= so access tokens do not leak into proxy logs on general API calls. */
export function queryTokenAllowedPath(reqPath: string): boolean {
  return reqPath.startsWith("/api/media/") || reqPath === "/api/files/content";
}

interface FailureBucket {
  count: number;
  resetAt: number;
}

/** Sliding-window limiter for failed auth attempts to slow brute-force guesses on exposed endpoints. */
export class AuthRateLimiter {
  private readonly buckets = new Map<string, FailureBucket>();
  constructor(
    private readonly maxFailures = 20,
    private readonly windowMs = 5 * 60_000,
    private readonly maxKeys = 2000
  ) {}

  retryAfterSeconds(key: string, nowMs = Date.now()): number {
    const b = this.buckets.get(key);
    if (!b) return 0;
    if (nowMs >= b.resetAt) {
      this.buckets.delete(key);
      return 0;
    }
    return b.count >= this.maxFailures ? Math.max(1, Math.ceil((b.resetAt - nowMs) / 1000)) : 0;
  }

  recordFailure(key: string, nowMs = Date.now()): void {
    const cur = this.buckets.get(key);
    if (!cur || nowMs >= cur.resetAt) {
      if (this.buckets.size >= this.maxKeys) {
        const oldest = this.buckets.keys().next().value;
        if (oldest !== undefined) this.buckets.delete(oldest);
      }
      this.buckets.set(key, { count: 1, resetAt: nowMs + this.windowMs });
      return;
    }
    cur.count += 1;
  }

  recordSuccess(key: string): void {
    this.buckets.delete(key);
  }
}

const authLimiter = new AuthRateLimiter();

function clientKey(c: Context): string {
  if (process.env.OPENBOT_TRUST_PROXY === "1") {
    const xff = c.req.header("x-forwarded-for")?.split(",")[0]?.trim();
    if (xff) return xff;
    const xri = c.req.header("x-real-ip")?.trim();
    if (xri) return xri;
  }
  const incoming = (c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined)?.incoming;
  return incoming?.socket?.remoteAddress || "unknown";
}

/** 상수시간 토큰 비교 (타이밍 누출 방지) */
function tokenOk(presented: string): boolean {
  const a = Buffer.from(presented);
  const b = Buffer.from(AUTH_TOKEN);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function extractToken(header: string | undefined): string {
  if (!header) return "";
  const m = header.match(/^Bearer\s+(.+)$/i);
  return (m?.[1] ?? "").trim();
}

/** /api 미들웨어 — health는 liveness 프로브를 위해 개방.
 * ?token= 쿼리 폴백은 헤더를 실을 수 없는 미디어·파일 뷰어 경로에만 허용한다. */
export async function requireAuth(c: Context, next: Next): Promise<Response | void> {
  if (!AUTH_ENABLED || c.req.path === "/api/health") return next();
  const key = clientKey(c);
  const retryAfter = authLimiter.retryAfterSeconds(key);
  if (retryAfter > 0) {
    c.header("Retry-After", String(retryAfter));
    return c.json({ error: "too many failed auth attempts" }, 429);
  }
  const presented =
    extractToken(c.req.header("authorization")) ||
    c.req.header("x-openbot-token") ||
    (queryTokenAllowedPath(c.req.path) ? c.req.query("token") ?? "" : "");
  if (!presented || !tokenOk(presented)) {
    authLimiter.recordFailure(key);
    return c.json({ error: "unauthorized" }, 401);
  }
  authLimiter.recordSuccess(key);
  return next();
}

/** WS 업그레이드 검사 — ?token= 파라미터 */
export function wsTokenOk(url: string | undefined): boolean {
  if (!AUTH_ENABLED) return true;
  try {
    const token = new URL(url ?? "", "http://x").searchParams.get("token") ?? "";
    return token.length > 0 && tokenOk(token);
  } catch {
    return false;
  }
}
