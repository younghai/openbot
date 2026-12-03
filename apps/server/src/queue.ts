import { db, uid, now, type JobRow } from "./db.js";
import { broadcast } from "./events.js";
import { runAgent, historyForProvider, getBot } from "./agent/loop.js";

/**
 * FIFO job queue per bot (nightly-labs openbot pattern): user sends, routines fire,
 * channels fan out — all become jobs. One job runs per bot at a time; paused bots
 * hold their jobs. Jobs are crash-safe rows in SQLite.
 */

export function enqueueJob(botId: string, conversationId: string, prompt: string, source: string, routineId?: string): JobRow {
  const id = uid();
  db.prepare("INSERT INTO queue_jobs (id, bot_id, conversation_id, prompt, source, status, created_at, routine_id) VALUES (?,?,?,?,?,?,?,?)").run(
    id, botId, conversationId, prompt.slice(0, 8000), source, "pending", now(), routineId ?? null
  );
  broadcast({ type: "queue.update", job: jobById(id) });
  void kickQueue();
  return jobById(id)!;
}

function jobById(id: string): JobRow | undefined {
  return db.prepare("SELECT * FROM queue_jobs WHERE id=?").get(id) as unknown as JobRow | undefined;
}

const inFlight = new Set<string>(); // bot ids currently running
/** 취소·와치독 신호를 실행 중 에이전트에 전달 (cooperative cancel): 루프 반복마다 검사 */
const stopSignals = new Set<string>();
/** one controller per running job: aborting it cuts the model call itself off mid-stream */
const aborts = new Map<string, AbortController>();

/** 실행 중(포함 대기) 잡 취소 — 러닝 잡도 다음 루프 반복에서 즉시 중단된다 (기존: pending만 취소 → 토큰 낭비) */
export function requestStop(jobId: string): void {
  stopSignals.add(jobId);
  aborts.get(jobId)?.abort();
}

export async function kickQueue(): Promise<void> {
  const pending = db.prepare("SELECT * FROM queue_jobs WHERE status='pending' ORDER BY created_at").all() as unknown as JobRow[];
  for (const job of pending) {
    if (inFlight.has(job.bot_id)) continue;
    const bot = getBot(job.bot_id);
    if (!bot) {
      // Nothing will ever run this one. It used to wait in the queue for good, and every later
      // kick walked past it again (measured: a retry of an interrupted job whose bot was deleted).
      db.prepare("UPDATE queue_jobs SET status='error', result=?, finished_at=? WHERE id=?").run("bot not found: the bot of this job was deleted", now(), job.id);
      continue;
    }
    if (bot.status !== "active") continue;
    void runJob(job.id);
  }
}

const JOB_TIMEOUT_MS = Number(process.env.OPENBOT_JOB_TIMEOUT_MS ?? 30 * 60_000);

async function runJob(jobId: string): Promise<void> {
  await Promise.race([runJobInner(jobId), watchdog(jobId)]);
}

/** A job that exceeds the watchdog is marked error — no more silent hangs (QwenPaw #8571 spirit). */
function watchdog(jobId: string): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(() => {
      requestStop(jobId); // the watchdog stops the agent too — it used to only flip the status while the agent kept running
      const job = jobById(jobId);
      if (job && job.status === "running") {
        db.prepare("UPDATE queue_jobs SET status='error', result=?, finished_at=? WHERE id=? AND status='running'").run(`watchdog: ${JOB_TIMEOUT_MS / 60000}분 초과`, now(), jobId);
        broadcast({ type: "chat.error", jobId, conversationId: job.conversation_id, error: "watchdog: 작업 시간 초과" });
        broadcast({ type: "queue.update", job: jobById(jobId) });
      }
      resolve();
    }, JOB_TIMEOUT_MS).unref?.();
  });
}


/** Pick the best responder for an un-mentioned channel message (OpenMausBot Jev pattern, local model). */
async function pickAutoResponder(botIds: string[], prompt: string, channelInstructions: string): Promise<string[]> {
  if (botIds.length <= 1) return botIds;
  try {
    const { getBot, getProviderForBot, historyForProvider } = await import("./agent/loop.js");
    const { providerForRow, textContent } = await import("./agent/providers.js");
    const roster = botIds.map((id) => {
      const b = getBot(id);
      return b ? `${b.name}: ${b.persona.slice(0, 80)}` : "?";
    }).join("\n");
    const provider = providerForRow(undefined); // default provider (local model)
    const res = await provider.chat({
      messages: [
        { role: "system", content: `Pick the best bot to answer this message. Reply with ONLY the bot name, nothing else.\n\nBots:\n${roster}${channelInstructions ? `\nChannel context: ${channelInstructions.slice(0, 200)}` : ""}` },
        { role: "user", content: prompt.slice(0, 300) },
      ],
      tools: [],
    });
    const pick = textContent(res.message.content).trim().toLowerCase();
    const match = botIds.find((id) => {
      const b = getBot(id);
      return b && pick.includes(b.name.toLowerCase());
    });
    return match ? [match] : [botIds[0]];
  } catch {
    return [botIds[0]];
  }
}

async function runJobInner(jobId: string): Promise<void> {
  const job = jobById(jobId);
  if (!job || job.status !== "pending") return;
  db.prepare("UPDATE queue_jobs SET status='running' WHERE id=?").run(jobId);
  broadcast({ type: "queue.update", job: jobById(jobId) });
  inFlight.add(job.bot_id);
  const abort = new AbortController();
  aborts.set(jobId, abort);
  try {
    const conv = db.prepare("SELECT * FROM conversations WHERE id=?").get(job.conversation_id) as unknown as { kind: string } | undefined;
    if (!conv) throw new Error("conversation missing");
    if (conv.kind === "channel") {
      const convRow = db.prepare("SELECT responder_mode, instructions FROM conversations WHERE id=?").get(job.conversation_id) as { responder_mode: string | null; instructions: string | null } | undefined;
      const mode = convRow?.responder_mode ?? "all";
      const channelInstructions = convRow?.instructions ?? "";
      const allMembers = db.prepare("SELECT bot_id, role FROM channel_members WHERE conversation_id=?").all(job.conversation_id) as { bot_id: string; role: string }[];
      // responder rules: 'all' = sequential (default), 'lead' = first active member only, 'auto' = model picks one
      let responders: string[];
      if (mode === "lead") {
        const lead = allMembers.find((m) => m.role === "lead") ?? allMembers[0];
        responders = lead ? [lead.bot_id] : [];
      } else if (mode === "auto") {
        const active = allMembers.filter((m) => getBot(m.bot_id)?.status === "active").map((m) => m.bot_id);
        responders = await pickAutoResponder(active, job.prompt, channelInstructions);
      } else {
        responders = allMembers.map((m) => m.bot_id);
      }
      for (const botId of responders) {
        const bot = getBot(botId);
        if (!bot || bot.status !== "active") continue;
        const res = await runAgent({
          botId,
          conversationId: job.conversation_id,
          history: historyForProvider(job.conversation_id, botId),
          depth: 0,
          visited: [botId],
          jobId,
          initiator: job.source === "routine" ? "routine" : "person",
          isCancelled: () => stopSignals.has(jobId),
          signal: abort.signal,
        });
        broadcast({ type: "chat.message", conversationId: job.conversation_id, botId, role: "assistant", content: res.text });
      }
    } else {
      const res = await runAgent({
        botId: job.bot_id,
        conversationId: job.conversation_id,
        history: historyForProvider(job.conversation_id, job.bot_id),
        depth: 0,
        visited: [job.bot_id],
        jobId,
        initiator: job.source === "routine" ? "routine" : "person",
        isCancelled: () => stopSignals.has(jobId),
        signal: abort.signal,
      });
      broadcast({ type: "chat.message", conversationId: job.conversation_id, botId: job.bot_id, role: "assistant", content: res.text });
    }
    if (stopSignals.has(jobId)) {
      db.prepare("UPDATE queue_jobs SET status='cancelled', result=?, finished_at=? WHERE id=? AND status='running'").run("user stopped", now(), jobId);
    } else {
      db.prepare("UPDATE queue_jobs SET status='done', result=?, finished_at=? WHERE id=?").run("", now(), jobId);
    }
    if (job.source === "routine" && job.routine_id) {
      // 실패 카운트는 '발화한 루틴'에 귀속 (기존: bot 단위 조회로 서로 다른 루틴끼리 카운트 오염)
      db.prepare("UPDATE routines SET failure_count=0 WHERE id=?").run(job.routine_id);
    }
    void import("./agent/loop.js").then((m) => m.maybeNameConversation(job.conversation_id));
  } catch (err) {
    const cancelled = stopSignals.has(jobId);
    // A failed request arrives as "fetch failed" with the reason on `cause` (connect ECONNREFUSED
    // 127.0.0.1:9, getaddrinfo ENOTFOUND …). Kept, it is what tells the user what to fix.
    const reason = err instanceof Error && err.cause instanceof Error ? err.cause.message : "";
    const message = err instanceof Error ? err.message : String(err);
    const msg = cancelled ? "사용자가 중단했습니다" : reason && !message.includes(reason) ? `${message} (${reason})` : message;
    db.prepare("UPDATE queue_jobs SET status=?, result=?, finished_at=? WHERE id=? AND status='running'").run(cancelled ? "cancelled" : "error", msg, now(), jobId);
    if (!cancelled && job.source === "routine" && job.routine_id) {
      db.prepare("UPDATE routines SET failure_count=failure_count+1 WHERE id=?").run(job.routine_id);
      const f = db.prepare("SELECT failure_count, enabled FROM routines WHERE id=?").get(job.routine_id) as { failure_count: number; enabled: number } | undefined;
      if (f && f.failure_count >= 10 && f.enabled) db.prepare("UPDATE routines SET enabled=0 WHERE id=?").run(job.routine_id);
    }
    broadcast({ type: "chat.error", jobId, conversationId: job.conversation_id, error: msg });
  } finally {
    inFlight.delete(job.bot_id);
    stopSignals.delete(jobId);
    aborts.delete(jobId);
    broadcast({ type: "queue.update", job: jobById(jobId) });
    void kickQueue();
  }
}

export function cancelJob(jobId: string): boolean {
  requestStop(jobId); // a running job is cut off where it is, not at the next loop iteration
  const res = db.prepare("UPDATE queue_jobs SET status='cancelled', finished_at=? WHERE id=? AND status='pending'").run(now(), jobId);
  broadcast({ type: "queue.update", job: jobById(jobId) });
  return res.changes > 0;
}

/** Cancel every pending/running job in a conversation (steering "stop"). */
export function cancelByConversation(conversationId: string): number {
  const rows = db.prepare("SELECT id FROM queue_jobs WHERE conversation_id=? AND status IN ('pending','running')").all(conversationId) as { id: string }[];
  for (const r of rows) cancelJob(r.id);
  return rows.length;
}

export function listJobs(limit = 50): JobRow[] {
  return db.prepare("SELECT * FROM queue_jobs ORDER BY created_at DESC LIMIT ?").all(limit) as unknown as JobRow[];
}

export interface InterruptedActionSummary {
  id: number;
  tool: string;
  decision: string;
  detail: string | null;
  created_at: number;
}

export interface InterruptedJobReview {
  job: JobRow;
  actions: InterruptedActionSummary[];
}

/** Mark any in-flight 'running' jobs as 'interrupted' on restart/shutdown so the user can review side effects before retrying. */
export function markRunningJobsInterrupted(
  reason = "서버 재시작으로 중단됨 — 완료된 도구 작업을 확인한 뒤 리뷰 후 재시도하세요"
): number {
  const rows = db.prepare("SELECT id FROM queue_jobs WHERE status='running'").all() as { id: string }[];
  if (rows.length === 0) return 0;
  db.prepare("UPDATE queue_jobs SET status='interrupted', result=?, finished_at=? WHERE status='running'").run(reason, now());
  for (const r of rows) {
    const updated = jobById(r.id);
    if (updated) broadcast({ type: "queue.update", job: updated });
  }
  return rows.length;
}

/** Return interrupted jobs with any audit-logged tool actions already recorded during each run. */
export function listInterruptedJobs(limit = 20): InterruptedJobReview[] {
  const jobs = db
    .prepare("SELECT * FROM queue_jobs WHERE status='interrupted' ORDER BY created_at DESC LIMIT ?")
    .all(limit) as unknown as JobRow[];
  return jobs.map((job) => ({
    job,
    actions: db
      .prepare("SELECT id, tool, decision, detail, created_at FROM audit_log WHERE conversation_id=? AND created_at>=? ORDER BY id ASC LIMIT 25")
      .all(job.conversation_id, job.created_at) as unknown as InterruptedActionSummary[],
  }));
}

export function reviewInterruptedJob(jobId: string): InterruptedJobReview | null {
  const job = jobById(jobId);
  if (!job) return null;
  const actions = db
    .prepare("SELECT id, tool, decision, detail, created_at FROM audit_log WHERE conversation_id=? AND created_at>=? ORDER BY id ASC LIMIT 25")
    .all(job.conversation_id, job.created_at) as unknown as InterruptedActionSummary[];
  return { job, actions };
}

/** Explicitly retry an interrupted job after human review. Only transitions from 'interrupted' -> 'retried' once. */
export function retryInterruptedJob(jobId: string): { ok: true; retriedFrom: string; job: JobRow } | { ok: false; code: 404 | 409; error: string } {
  const job = jobById(jobId);
  if (!job) return { ok: false, code: 404, error: "job not found" };
  if (job.status !== "interrupted") {
    return { ok: false, code: 409, error: `job is '${job.status}', only 'interrupted' jobs can be retried after review` };
  }
  if (!getBot(job.bot_id) || !db.prepare("SELECT 1 FROM conversations WHERE id=?").get(job.conversation_id)) {
    return { ok: false, code: 409, error: "the bot or the conversation of this job no longer exists; dismiss it instead" };
  }
  const next = enqueueJob(job.bot_id, job.conversation_id, job.prompt, job.source, job.routine_id ?? undefined);
  db.prepare("UPDATE queue_jobs SET status='retried', result=? WHERE id=? AND status='interrupted'").run(`retried as ${next.id}`, job.id);
  const oldUpdated = jobById(job.id);
  if (oldUpdated) broadcast({ type: "queue.update", job: oldUpdated });
  return { ok: true, retriedFrom: job.id, job: next };
}

/** Dismiss an interrupted job after reviewing its partial effects without re-running it. */
export function dismissInterruptedJob(jobId: string): { ok: true } | { ok: false; code: 404 | 409; error: string } {
  const job = jobById(jobId);
  if (!job) return { ok: false, code: 404, error: "job not found" };
  if (job.status !== "interrupted") {
    return { ok: false, code: 409, error: `job is '${job.status}', only 'interrupted' jobs can be dismissed` };
  }
  db.prepare("UPDATE queue_jobs SET status='cancelled', result='dismissed after review' WHERE id=? AND status='interrupted'").run(job.id);
  const updated = jobById(job.id);
  if (updated) broadcast({ type: "queue.update", job: updated });
  return { ok: true };
}
