import { lookup as dnsLookup } from "node:dns/promises";
import fs from "node:fs";
import { isIP } from "node:net";
import path from "node:path";
import { db, uid, now, type BotRow, type ComputerRow } from "../db.js";
import { chainAsks, requestApproval, scopedAllowActive } from "../approvals.js";

export interface ToolContext {
  bot: BotRow;
  computer: ComputerRow;
  conversationId: string;
  /** delegation depth; 0 = human-triggered top level */
  depth: number;
  /** bot ids already in the delegation chain (cycle guard) */
  visited: string[];
  /** 누가 이 실행을 시작했는지 (CK initiator_kind): person | routine | handoff */
  initiator?: "person" | "routine" | "handoff";
}

export interface ToolSpec {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  execute: (ctx: ToolContext, args: Record<string, unknown>) => Promise<unknown>;
  /** internal tools are hidden from subagents at depth > 0 */
  internal?: boolean;
}

/**
 * P2 error contract: annotate tool failures with retry safety so the model
 * doesn't blindly retry side-effecting operations.
 */
export function retryHint(code: string, retry: "safe" | "unsafe" | "unknown", suggestion?: string): string {
  const label = retry === "safe" ? "재시도 안전" : retry === "unsafe" ? "재시도 위험(부작용 가능)" : "재시도 판단 필요";
  return `[${code} · ${label}${suggestion ? ` — ${suggestion}` : ""}]`;
}

export class ToolDenial extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = "ToolDenial";
  }
}

const registry = new Map<string, ToolSpec>();

export function registerTool(spec: ToolSpec): void {
  registry.set(spec.name, spec);
}

export function toolSpecsFor(depth: number): ToolSpec[] {
  return [...registry.values()].filter((t) => depth === 0 || !t.internal);
}

export function audit(
  ctx: ToolContext | null,
  tool: string,
  args: Record<string, unknown>,
  decision: "allow" | "deny" | "error",
  detail: string
): void {
  db.prepare(
    "INSERT INTO audit_log (bot_id, conversation_id, tool, args, decision, detail, created_at, initiator) VALUES (?,?,?,?,?,?,?,?)"
  ).run(ctx?.bot.id ?? null, ctx?.conversationId ?? null, tool, JSON.stringify(args).slice(0, 2000), decision, detail.slice(0, 2000), now(), ctx?.initiator ?? "person");
}

/**
 * Resolve a relative/absolute path against the computer workspace, denying escapes.
 *
 * A command can leave a link in the workspace, and the server opens what the model or the person
 * asks for without confinement: a link to the vault key made fs.read return the key, fs.write and
 * the interpreter's start-up overwrote whatever the link pointed at (all measured 2026-12-04).
 * So the name must be inside the workspace and so must be the place it really leads.
 */
export function safeWorkspacePath(workspaceRoot: string, requested: string): string {
  const clean = requested.replace(/^~\//, "");
  const resolved = path.resolve(workspaceRoot, clean);
  const root = path.resolve(workspaceRoot);
  if (resolved !== root && !resolved.startsWith(root + path.sep)) {
    throw new ToolDenial(`path '${requested}' escapes the computer workspace`);
  }
  // where the workspace really is; it must be a directory of its own, not a link put in its place
  const realRoot = realPathOf(root);
  if (!realRoot || (fs.existsSync(root) && fs.lstatSync(root).isSymbolicLink())) {
    throw new ToolDenial("the computer workspace itself is a link, so nothing in it is opened");
  }
  const real = realPathOf(resolved);
  if (!real || (real !== realRoot && !real.startsWith(realRoot + path.sep))) {
    throw new ToolDenial(`path '${requested}' leaves the computer workspace through a link`);
  }
  return resolved;
}

/**
 * The path as the kernel names it. What is not there yet is named by its nearest ancestor that
 * is. Null for a link that leads nowhere: where it points is anyone's guess.
 */
function realPathOf(p: string): string | null {
  let there = true;
  try {
    fs.lstatSync(p);
  } catch (err) {
    // a name that cannot be looked up at all (ENOTDIR) is left to the caller's own open to report
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") return path.resolve(p);
    there = false;
  }
  if (there) {
    try {
      return fs.realpathSync.native(p);
    } catch {
      return null;
    }
  }
  const parent = path.dirname(p);
  if (parent === p) return p;
  const realParent = realPathOf(parent);
  return realParent ? path.join(realParent, path.basename(p)) : null;
}

/** True only for globally routable IPv4 or IPv6 addresses (blocks loopback, RFC1918, CGNAT, link-local, multicast, ULA, and IPv4-mapped private IPv6). */
export function isPublicAddress(address: string): boolean {
  const ip = address.trim().toLowerCase().replace(/^\[|\]$/g, "");
  const mappedV4 = ip.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mappedV4) return isPublicAddress(mappedV4[1]);
  // Node's URL normalizes ::ffff:127.0.0.1 into ::ffff:7f00:1
  const mappedHex = ip.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (mappedHex) {
    const hi = parseInt(mappedHex[1], 16);
    const lo = parseInt(mappedHex[2], 16);
    return isPublicAddress(`${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`);
  }
  if (isIP(ip) === 4) {
    const [a, b] = ip.split(".").map(Number);
    return !(
      a === 0 ||
      a === 10 ||
      a === 127 ||
      a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && (b === 168 || b === 0 || b === 2)) ||
      (a === 198 && (b === 18 || b === 19 || b === 51)) ||
      (a === 203 && b === 0)
    );
  }
  if (isIP(ip) === 6) {
    let normalized: string;
    try {
      normalized = new URL(`http://[${ip}]`).hostname.slice(1, -1).toLowerCase();
    } catch {
      return false;
    }
    const second = Number.parseInt(normalized.split(":")[1] || "0", 16);
    if (normalized.startsWith("2001:") && second < 0x200) return false;
    if (normalized.startsWith("3fff:") && second < 0x1000) return false;
    return /^[23][0-9a-f]{3}:/.test(normalized) && !/^(2001:(0:|db8:|10:|20:)|2002:)/.test(normalized);
  }
  return false;
}

function isSsrfAllowlisted(url: URL): boolean {
  // 명시적 허용 목록 (OPENBOT_SSRF_ALLOW_HOSTS) — 로컬 픽스처·사내 프록시 같은 의도적 탈출구.
  // 항목 형식: host | host:port | host:port/path-prefix (정확한 host[:port]와 path 접두가 모두 일치해야 통과).
  const allowEntries = (process.env.OPENBOT_SSRF_ALLOW_HOSTS ?? "").split(",").map((h) => h.trim()).filter(Boolean);
  return allowEntries.some((entry) => {
    const [hostPort, pathPrefix] = entry.split("/");
    const [h, p] = hostPort.split(":");
    if (url.hostname !== h) return false;
    if (p && url.port !== p) return false;
    if (pathPrefix && !url.pathname.startsWith("/" + pathPrefix)) return false;
    return true;
  });
}

export function assertPublicHttpUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ToolDenial(`invalid URL: ${raw}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new ToolDenial(`only http(s) URLs are allowed, got ${url.protocol}`);
  }
  if (url.username || url.password) {
    throw new ToolDenial("URLs with embedded credentials are blocked");
  }
  if (isSsrfAllowlisted(url)) return url;
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) {
    throw new ToolDenial(`target host '${url.hostname}' is a private/loopback address and is blocked`);
  }
  if (isIP(host) !== 0 && !isPublicAddress(host)) {
    throw new ToolDenial(`target host '${url.hostname}' is a private/loopback address and is blocked`);
  }
  return url;
}

export type DnsLookupFn = (hostname: string) => Promise<{ address: string }[]>;

/** Full SSRF check including DNS resolution so public hostnames resolving to private IPs are blocked. */
export async function assertPublicHttpUrlAsync(
  raw: string,
  resolve: DnsLookupFn = (h) => dnsLookup(h, { all: true })
): Promise<URL> {
  const url = assertPublicHttpUrl(raw);
  if (isSsrfAllowlisted(url)) return url;
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (isIP(host) !== 0) return url;
  let records: { address: string }[];
  try {
    records = await resolve(host);
  } catch {
    throw new ToolDenial(`could not resolve host '${url.hostname}'`);
  }
  if (!records.length || records.some((r) => !isPublicAddress(r.address))) {
    throw new ToolDenial(`target host '${url.hostname}' resolves to a private/loopback address and is blocked`);
  }
  return url;
}

/**
 * The single entry point for every tool execution: approval gate, policy gate,
 * audit trail, execution. Mirrors CopilotKit OpenBot's "every action decided
 * before it happens and recorded after". Tools whose policy is 'ask' block on
 * a human decision (see approvals.ts) before anything runs.
 */
export async function executeTool(
  ctx: ToolContext,
  name: string,
  args: Record<string, unknown>
): Promise<{ ok: boolean; result: unknown }> {
  const spec = registry.get(name);
  if (!spec) {
    // dynamic tool sources (mcp.*, api.*, composio.*, pd.*, treg.*) go through the same gates
    const gate = await gateApproval(ctx, name, args);
    if (!gate.allowed) return { ok: false, result: { error: gate.reason } };
    const rowId = insertAudit(ctx, name, args, "allow", gate.approved ? "user approved; executing" : "dynamic tool source; executing");
    try {
      const { dispatchDynamicTool } = await import("./dynamic.js");
      const result = await dispatchDynamicTool(name, args);
      db.prepare("UPDATE audit_log SET detail='executed' WHERE id=?").run(rowId);
      return { ok: true, result };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      db.prepare("UPDATE audit_log SET decision='error', detail=? WHERE id=?").run(msg, rowId);
      return { ok: false, result: { error: msg } };
    }
  }
  if (spec.internal && ctx.depth > 0) {
    audit(ctx, name, args, "deny", `internal tool not available to subagents (depth ${ctx.depth})`);
    return { ok: false, result: { error: `tool '${name}' is not available at delegation depth ${ctx.depth}` } };
  }
  const gate = await gateApproval(ctx, name, args);
  if (!gate.allowed) return { ok: false, result: { error: gate.reason } };
  // checkpoint the workspace right before approved side-effect tools run
  if (name === "terminal.exec" || name === "fs.write") void snapshotBeforeTool(ctx);
  const rowId = insertAudit(ctx, name, args, "allow", gate.approved ? "user approved; executing" : "policy check passed; executing");
  try {
    const result = await spec.execute(ctx, args);
    db.prepare("UPDATE audit_log SET detail='executed' WHERE id=?").run(rowId);
    return { ok: true, result };
  } catch (err) {
    const isDenial = err instanceof ToolDenial;
    const msg = err instanceof Error ? err.message : String(err);
    db.prepare("UPDATE audit_log SET decision=?, detail=? WHERE id=?").run(isDenial ? "deny" : "error", msg, rowId);
    return { ok: false, result: { error: msg } };
  }
}


/** Best-effort workspace snapshot before a side-effect tool runs (see checkpoints.ts). */
async function snapshotBeforeTool(ctx: ToolContext): Promise<void> {
  try {
    const { workspaceFor, ensureWorkspace } = await import("../computers/index.js");
    const ws = ensureWorkspace(workspaceFor(ctx.computer, ctx.bot.id));
    const { snapshotSync } = await import("../checkpoints.js");
    snapshotSync(ws, `${ctx.computer.name}:${ctx.bot.name}`, `before ${ctx.conversationId ?? "run"}`);
  } catch {
    // snapshots must never break tool execution
  }
}

interface GateResult {
  allowed: boolean;
  approved: boolean;
  reason?: string;
}

/** 사용자 거부를 모델에게 전달하는 하나의 문장 (CopilotKit approval-outcomes DECLINED_BY_PERSON 패턴):
 * 사실(누가 결정했는지) + 지시(우회 금지·보고 방법)를 함께 주어 모델이 다른 길을 찾지 않게 한다. */
const DECLINED_BY_PERSON_NOTE =
  "사용자가 이 도구 실행 승인을 거부했습니다. 이것은 정책이나 보안 제약이 아니라 사용자 본인의 결정입니다. " +
  "사용자가 말로 다시 요청하지 않는 한 이 작업이나 동등한 우회 방법을 시도하지 말고, 거부되어 실행하지 못했다고 그대로 보고하세요.";

async function gateApproval(ctx: ToolContext, name: string, args: Record<string, unknown>): Promise<GateResult> {
  // the chain of bots this run went through, the one the user addressed first; this bot is the last
  const chain = ctx.visited.length ? ctx.visited : [ctx.bot.id];
  if (!chainAsks(name, chain)) return { allowed: true, approved: false };
  // 스코프 허용(이 대화에서/이 봇에서 항상)은 사용자가 이 봇과 직접 나눈 실행에서만 통과시킨다 —
  // 위임으로 들어온 실행은 사슬의 어느 봇이 승인을 요구하면 묻는다. 잠금 프리셋은 스코프 허용을 무시(가장 엄격한 규칙이 이긴다)
  const scope = chain.length === 1 ? scopedAllowActive(ctx.bot.id, ctx.conversationId, name) : null;
  if (scope) {
    audit(ctx, name, args, "allow", `policy check passed (allowed: ${scope})`);
    return { allowed: true, approved: true };
  }
  const verdict = await requestApproval(ctx, name, args);
  if (verdict === "approved") return { allowed: true, approved: true };
  const reason =
    verdict === "denied" ? DECLINED_BY_PERSON_NOTE
    : verdict === "expired" ? `tool '${name}' blocked: approval timed out (10분 무응답)`
    : `tool '${name}' not approved`;
  audit(ctx, name, args, "deny", `approval ${verdict}`);
  return { allowed: false, approved: false, reason };
}

function insertAudit(
  ctx: ToolContext | null,
  tool: string,
  args: Record<string, unknown>,
  decision: "allow" | "deny" | "error",
  detail: string
): number {
  db.prepare(
    "INSERT INTO audit_log (bot_id, conversation_id, tool, args, decision, detail, created_at, initiator) VALUES (?,?,?,?,?,?,?,?)"
  ).run(ctx?.bot.id ?? null, ctx?.conversationId ?? null, tool, JSON.stringify(args).slice(0, 2000), decision, detail.slice(0, 2000), now(), ctx?.initiator ?? "person");
  const row = db.prepare("SELECT last_insert_rowid() AS id").get() as { id: number };
  return row.id;
}

export function newId(): string {
  return uid();
}
