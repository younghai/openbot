import { describe, expect, it } from "vitest";
import { AuthRateLimiter, queryTokenAllowedPath } from "../src/auth.js";

describe("auth hardening", () => {
  it("restricts ?token= query fallback to media and file content paths", () => {
    expect(queryTokenAllowedPath("/api/media/attach-123.png")).toBe(true);
    expect(queryTokenAllowedPath("/api/files/content")).toBe(true);
    expect(queryTokenAllowedPath("/api/bootstrap")).toBe(false);
    expect(queryTokenAllowedPath("/api/settings/credentials")).toBe(false);
    expect(queryTokenAllowedPath("/api/bots")).toBe(false);
  });

  it("rate-limits repeated auth failures and clears on success or window expiry", () => {
    const limiter = new AuthRateLimiter(3, 60_000, 10);
    const t0 = 1_000_000;
    expect(limiter.retryAfterSeconds("1.2.3.4", t0)).toBe(0);
    limiter.recordFailure("1.2.3.4", t0);
    limiter.recordFailure("1.2.3.4", t0 + 100);
    expect(limiter.retryAfterSeconds("1.2.3.4", t0 + 200)).toBe(0);
    limiter.recordFailure("1.2.3.4", t0 + 300);
    expect(limiter.retryAfterSeconds("1.2.3.4", t0 + 400)).toBeGreaterThan(0);
    // Different IP is unaffected
    expect(limiter.retryAfterSeconds("5.6.7.8", t0 + 400)).toBe(0);
    // Window expiry clears the block
    expect(limiter.retryAfterSeconds("1.2.3.4", t0 + 60_001)).toBe(0);
    // Success clears failures
    limiter.recordFailure("9.9.9.9", t0);
    limiter.recordFailure("9.9.9.9", t0);
    limiter.recordFailure("9.9.9.9", t0);
    expect(limiter.retryAfterSeconds("9.9.9.9", t0 + 1)).toBeGreaterThan(0);
    limiter.recordSuccess("9.9.9.9");
    expect(limiter.retryAfterSeconds("9.9.9.9", t0 + 1)).toBe(0);
  });
});
