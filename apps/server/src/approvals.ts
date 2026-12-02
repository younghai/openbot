import { db, uid, now } from "./db.js";
import { broadcast } from "./events.js";
import { POLICY_PRESETS, derivePolicyPreset, presetMismatches, type PolicyMode, type PolicyPreset } from "./policy-presets.js";

/**
 * Tool approval queue: side-effecting tools wait for a human decision before
 * running. Verdicts arrive through REST (/api/approvals/:id/approve|deny),
 * everyone is notified over WS, and undecided requests expire — the safe
 * direction — after APPROVAL_TIMEOUT_MS or on server restart.
 */

export type ApprovalStatus = "pending" | "approved" | "denied" | "expired";
export type ApprovalVerdict = "approved" | "denied" | "expired";

export interface ApprovalRow {
  id: string;
  bot_id: string | null;
  conversation_id: string | null;
  tool: string;
  args: string | null;
  status: ApprovalStatus;
  decided_at: number | null;
  detail: string | null;
  created_at: number;
}

const APPROVAL_TIMEOUT_MS = Number(process.env.OPENBOT_APPROVAL_TIMEOUT_MS ?? 10 * 60_000);

interface Waiter {
  resolve: (v: ApprovalVerdict) => void;
  timer: ReturnType<typeof setTimeout>;
}
const waiters = new Map<string, Waiter>();

// 시크릿 직주입 페이로드 (CK computer_request_secret 패턴): 승인 카드에 입력된 값은
// 메모리에서만 살아있고 도구가 소진하면 지운다. 감사 로그에는 글자수만 남는다.
const secretPayloads = new Map<string, { value: string; at: number }>();
const SECRET_TTL_MS = 5 * 60_000;
export function setApprovalSecret(id: string, value: string): void {
  secretPayloads.set(id, { value, at: Date.now() });
}
export function takeApprovalSecret(id: string): string | undefined {
  const v = secretPayloads.get(id);
  secretPayloads.delete(id);
  return v?.value;
}
// 미소신 시크릿은 5분 후 파기 (승인 만료·거부 경로에서 도구가 소진하지 못한 값)
setInterval(() => {
  const cutoff = Date.now() - SECRET_TTL_MS;
  for (const [id, v] of secretPayloads) {
    if (v.at < cutoff) secretPayloads.delete(id);
  }
}, 60_000).unref?.();

/**
 * The preset a bot carries on its own (templates set it, the edit modal can change it).
 * undefined = the bot follows the global policy.
 */
export function botPolicyPreset(botId: string | null | undefined): PolicyPreset | undefined {
  if (!botId) return undefined;
  const row = db.prepare("SELECT policy_preset FROM bots WHERE id=?").get(botId) as { policy_preset: string | null } | undefined;
  return row?.policy_preset ? POLICY_PRESETS.find((p) => p.id === row.policy_preset) : undefined;
}

interface PolicyRow {
  tool: string;
  mode: string;
  explicit: number;
}

/**
 * The policy one tool call runs under, most binding first:
 * 1. what the person decided for this tool in the 승인 Inbox (explicit);
 * 2. the bot's own preset, for the tools it lists — unless the instance is on 잠금;
 * 3. the instance-wide row; a tool with no row asks.
 *
 * A bot's own preset applies to that bot only. Before that it was applied to the global table,
 * so creating one "data analyst" bot switched every other bot in the instance to
 * terminal-without-approval (measured: a general assistant ran a shell command unasked right
 * after a template bot was added). 잠금 outranks a bot's own preset: the strictest rule wins.
 */
export function policyFor(tool: string, botId?: string | null): "allow" | "ask" {
  const row = db.prepare("SELECT mode, explicit FROM tool_policies WHERE tool=?").get(tool) as PolicyRow | undefined;
  if (row?.explicit) return row.mode === "allow" ? "allow" : "ask";
  const own = botPolicyPreset(botId)?.changes[tool];
  if (own && !policyIsLocked()) return own;
  return row?.mode === "allow" ? "allow" : "ask";
}

export function listToolPolicies(): PolicyRow[] {
  return db.prepare("SELECT tool, mode, explicit FROM tool_policies ORDER BY tool").all() as unknown as PolicyRow[];
}

/**
 * What the person decided for one tool, above every preset (a bot's own included). `null` takes
 * the decision back: the tool returns to the preset's value, or keeps its row and stops
 * overriding when no preset lists it.
 */
export function setToolPolicy(tool: string, mode: PolicyMode | null): PolicyRow {
  if (mode === null) {
    const back = POLICY_PRESETS.find((p) => p.id === currentPolicyPreset())?.changes[tool];
    if (back) db.prepare("UPDATE tool_policies SET mode=?, explicit=0 WHERE tool=?").run(back, tool);
    else db.prepare("UPDATE tool_policies SET explicit=0 WHERE tool=?").run(tool);
  } else {
    db.prepare("INSERT INTO tool_policies (tool, mode, explicit) VALUES (?,?,1) ON CONFLICT(tool) DO UPDATE SET mode=excluded.mode, explicit=1").run(tool, mode);
  }
  return db.prepare("SELECT tool, mode, explicit FROM tool_policies WHERE tool=?").get(tool) as unknown as PolicyRow;
}

// ---------------------------------------------------------------- policy presets (data lives in policy-presets.ts)

export { POLICY_PRESETS, type PolicyMode, type PolicyPreset } from "./policy-presets.js";

/** Applying a preset here makes it the policy of EVERY bot: per-bot presets are cleared. */
export function applyPolicyPreset(presetId: string): PolicyPreset {
  const preset = POLICY_PRESETS.find((p) => p.id === presetId);
  if (!preset) throw new Error(`unknown policy preset '${presetId}'`);
  const up = db.prepare("INSERT INTO tool_policies (tool, mode, explicit) VALUES (?,?,0) ON CONFLICT(tool) DO UPDATE SET mode=excluded.mode, explicit=0");
  for (const [tool, mode] of Object.entries(preset.changes)) up.run(tool, mode);
  // a preset applied is the instance's whole policy: what was set by hand goes with the per-bot ones
  db.prepare("UPDATE tool_policies SET explicit=0 WHERE explicit<>0").run();
  db.prepare("UPDATE bots SET policy_preset=NULL WHERE policy_preset IS NOT NULL").run();
  return preset;
}

/** Valid preset id for a bot, or null for "follow the global policy". Throws on anything else. */
export function normalizeBotPreset(value: unknown): string | null {
  if (value === null || value === "" || value === undefined) return null;
  const id = String(value);
  if (!POLICY_PRESETS.some((p) => p.id === id)) throw new Error(`unknown policy preset '${id}'`);
  return id;
}

/** Which preset the current tool_policies rows are an instance of (derived, not stored). */
export function currentPolicyPreset(): string {
  return derivePolicyPreset(db.prepare("SELECT tool, mode, explicit FROM tool_policies").all() as { tool: string; mode: string; explicit: number }[]);
}

/** True while the operator's own preset is 잠금 — it outranks every bot's own preset and every saved allowance. */
export function policyIsLocked(): boolean {
  return currentPolicyPreset() === "locked";
}

/**
 * Whether a tool call has to ask when its run has passed through several bots.
 *
 * A delegated run holds every policy in its chain: the bot the user addressed and each bot the
 * job went through. bot.delegate is allowed for every bot, and a peer used to run under its own
 * policy alone — measured: a default-policy bot delegated to a workshop bot, and the workshop bot
 * ran terminal.exec unasked. The strictest rule in the chain wins.
 */
export function chainAsks(tool: string, botIds: readonly string[]): boolean {
  return botIds.some((id) => policyFor(tool, id) === "ask");
}

// Rows that fit no preset show as "사용자 정의" in the 승인 Inbox and do not outrank a bot's own
// preset. An instance can only get there by hand-edited rows: until presets were derived from the
// rows that exist, a tool added by a later version was seeded with this list's default instead of
// the operator's choice, and a locked instance turned into "custom" without anyone touching it.
{
  const rows = db.prepare("SELECT tool, mode, explicit FROM tool_policies").all() as { tool: string; mode: string; explicit: number }[];
  if (derivePolicyPreset(rows) === "custom") {
    const closest = [...POLICY_PRESETS].sort((a, b) => presetMismatches(rows, a) - presetMismatches(rows, b))[0];
    console.warn(`[openbot] tool policies match no preset (${presetMismatches(rows, closest)} tool(s) differ from '${closest.name}'). They do not outrank per-bot presets or saved allowances — re-apply a preset in 승인 Inbox.`);
  }
}

function getApproval(id: string): ApprovalRow | undefined {
  return db.prepare("SELECT * FROM approvals WHERE id=?").get(id) as unknown as ApprovalRow | undefined;
}

// ---------------------------------------------------------------- scoped allows (CopilotKit OpenBot 패턴)

/**
 * 승인 결정의 지속(CopilotKit OpenBot approvals.md 패턴):
 * - once: 이번만 (기존 동작)
 * - conversation: 같은 대화·같은 봇·같은 도구는 더 묻지 않음
 * - always: 같은 봇·같은 도구는 어디서든 더 묻지 않음 (사용자 규칙으로 저장)
 * 잠금 프리셋은 "가장 엄격한 규칙이 이긴다" 원칙으로 스코프 허용을 무시한다.
 */
export type AllowScope = "once" | "conversation" | "always";

export function scopedAllowActive(botId: string, conversationId: string | null, tool: string): string | null {
  if (policyIsLocked()) return null; // locked outranks every saved allowance
  const conv = conversationId ?? "";
  const row = db.prepare(
    "SELECT scope FROM approval_allows WHERE tool=? AND bot_id=? AND (scope='bot' OR (scope='conversation' AND conversation_id=?)) LIMIT 1"
  ).get(tool, botId, conv) as { scope: string } | undefined;
  return row?.scope ?? null;
}

export interface AllowRow {
  scope: string;
  conversation_id: string;
  bot_id: string;
  tool: string;
  created_at: number;
}

export function listApprovalAllows(): AllowRow[] {
  return db.prepare("SELECT * FROM approval_allows ORDER BY created_at DESC LIMIT 200").all() as unknown as AllowRow[];
}

export function removeApprovalAllow(scope: string, conversationId: string, botId: string, tool: string): void {
  db.prepare("DELETE FROM approval_allows WHERE scope=? AND conversation_id=? AND bot_id=? AND tool=?").run(scope, conversationId, botId, tool);
}

export function listApprovals(status?: string, conversationId?: string): ApprovalRow[] {
  const where: string[] = [];
  const params: (string | number)[] = [];
  if (status) { where.push("status=?"); params.push(status); }
  if (conversationId) { where.push("conversation_id=?"); params.push(conversationId); }
  const sql = `SELECT * FROM approvals ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY created_at DESC LIMIT 200`;
  return db.prepare(sql).all(...params) as unknown as ApprovalRow[];
}

export function decideApproval(id: string, decision: "approved" | "denied", allowScope: AllowScope = "once"): { ok: boolean; error?: string } {
  const row = getApproval(id);
  if (!row) return { ok: false, error: "approval not found" };
  if (row.status !== "pending") return { ok: false, error: `approval already ${row.status}` };
  db.prepare("UPDATE approvals SET status=?, decided_at=?, detail=? WHERE id=? AND status='pending'").run(decision, now(), allowScope !== "once" ? `allowed: ${allowScope}` : null, id);
  if (decision === "approved" && allowScope !== "once" && row.bot_id) {
    if (allowScope === "conversation" && row.conversation_id) {
      db.prepare("INSERT OR IGNORE INTO approval_allows (scope, conversation_id, bot_id, tool, created_at) VALUES ('conversation',?,?,?,?)")
        .run(row.conversation_id, row.bot_id, row.tool, now());
    } else if (allowScope === "always") {
      db.prepare("INSERT OR IGNORE INTO approval_allows (scope, conversation_id, bot_id, tool, created_at) VALUES ('bot','',?,?,?)")
        .run(row.bot_id, row.tool, now());
    }
  }
  const waiter = waiters.get(id);
  if (waiter) {
    clearTimeout(waiter.timer);
    waiters.delete(id);
    waiter.resolve(decision);
  }
  broadcast({ type: "approval.decided", id, status: decision });
  return { ok: true };
}

/** Create a pending approval and block the calling tool execution until decided or expired. */
export async function requestApproval(
  ctx: { bot: { id: string }; conversationId: string | null },
  tool: string,
  args: Record<string, unknown>
): Promise<ApprovalVerdict> {
  return (await requestApprovalDetailed(ctx, tool, args)).verdict;
}

/** 승인 행 id까지 필요한 도구용 (시크릿 직주입이 카드 id로 페이로드를 회수한다). */
export async function requestApprovalDetailed(
  ctx: { bot: { id: string }; conversationId: string | null },
  tool: string,
  args: Record<string, unknown>
): Promise<{ verdict: ApprovalVerdict; id: string }> {
  const id = uid();
  db.prepare(
    "INSERT INTO approvals (id, bot_id, conversation_id, tool, args, status, created_at) VALUES (?,?,?,?,?,'pending',?)"
  ).run(id, ctx.bot.id, ctx.conversationId, tool, JSON.stringify(args).slice(0, 2000), now());
  broadcast({ type: "approval.requested", approval: getApproval(id) });

  const verdict = await new Promise<ApprovalVerdict>((resolve) => {
    const timer = setTimeout(() => {
      waiters.delete(id);
      db.prepare("UPDATE approvals SET status='expired', decided_at=? WHERE id=? AND status='pending'").run(now(), id);
      broadcast({ type: "approval.decided", id, status: "expired" });
      resolve("expired");
    }, APPROVAL_TIMEOUT_MS);
    waiters.set(id, { resolve, timer });
  });
  return { verdict, id };
}

/** No waiter survives a restart: undecided requests become denials-equivalent (expired). */
export function expirePendingOnBoot(): void {
  const r = db.prepare("UPDATE approvals SET status='expired', detail='server restart', decided_at=? WHERE status='pending'").run(now());
  if (r.changes > 0) console.log(`[openbot] expired ${r.changes} pending approval(s) from before restart`);
}
