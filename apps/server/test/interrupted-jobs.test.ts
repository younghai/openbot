import { describe, expect, it } from "vitest";
import { db, now, uid } from "../src/db.js";
import {
  dismissInterruptedJob,
  kickQueue,
  listInterruptedJobs,
  markRunningJobsInterrupted,
  retryInterruptedJob,
  reviewInterruptedJob,
} from "../src/queue.js";
import { conversationsRouter } from "../src/routes/conversations.js";
import { botsRouter } from "../src/routes/bots.js";
// the server always loads this module before a route runs, and the bot delete route writes its table
import "../src/skill-proposals.js";

describe("interrupted job review and retry lifecycle", () => {
  it("marks running jobs interrupted, surfaces recorded side effects, and retries once safely", () => {
    const botId = `bot-${uid()}`;
    const convId = `conv-${uid()}`;
    const jobId = `job-${uid()}`;
    const startedAt = now() - 5000;

    db.prepare("INSERT INTO bots (id, name, emoji, persona, status, created_at) VALUES (?,?,?,?,?,?)").run(
      botId, "RetryBot", "🔁", "test", "paused", startedAt
    );
    db.prepare("INSERT INTO conversations (id, kind, title, bot_id, created_at) VALUES (?,?,?,?,?)").run(
      convId, "dm", "Retry DM", botId, startedAt
    );
    db.prepare("INSERT INTO queue_jobs (id, bot_id, conversation_id, prompt, source, status, created_at) VALUES (?,?,?,?,?,?,?)").run(
      jobId, botId, convId, "generate weekly report", "routine", "running", startedAt
    );
    db.prepare("INSERT INTO audit_log (bot_id, conversation_id, tool, args, decision, detail, created_at, initiator) VALUES (?,?,?,?,?,?,?,?)").run(
      botId, convId, "fs.write", '{"path":"report.md"}', "allow", "executed", startedAt + 1000, "routine"
    );

    const marked = markRunningJobsInterrupted();
    expect(marked).toBeGreaterThanOrEqual(1);

    const review = reviewInterruptedJob(jobId);
    expect(review?.job.status).toBe("interrupted");
    expect(review?.actions.map((a) => a.tool)).toContain("fs.write");

    const listed = listInterruptedJobs(20);
    expect(listed.some((item) => item.job.id === jobId)).toBe(true);

    const retried = retryInterruptedJob(jobId);
    expect(retried.ok).toBe(true);
    if (retried.ok) {
      expect(retried.retriedFrom).toBe(jobId);
      expect(retried.job.status).toBe("pending");
      expect(retried.job.prompt).toBe("generate weekly report");
    }

    // Second retry on the same interrupted job must be refused (idempotent guard)
    const again = retryInterruptedJob(jobId);
    expect(again.ok).toBe(false);
    if (!again.ok) expect(again.code).toBe(409);

    // Dismissing another interrupted job moves it to cancelled
    const job2 = `job-${uid()}`;
    db.prepare("INSERT INTO queue_jobs (id, bot_id, conversation_id, prompt, source, status, created_at) VALUES (?,?,?,?,?,?,?)").run(
      job2, botId, convId, "old task", "user", "interrupted", now()
    );
    expect(dismissInterruptedJob(job2)).toEqual({ ok: true });
    expect(dismissInterruptedJob(job2)).toMatchObject({ ok: false, code: 409 });
  });

  it("exposes interrupted list, retry (202/409), and dismiss over HTTP routes", async () => {
    const botId = `bot-http-${uid()}`;
    const convId = `conv-http-${uid()}`;
    const j1 = `job-http-1-${uid()}`;
    const j2 = `job-http-2-${uid()}`;
    const t = now();
    db.prepare("INSERT INTO bots (id, name, emoji, persona, status, created_at) VALUES (?,?,?,?,?,?)").run(
      botId, "HttpRetryBot", "🔁", "test", "paused", t
    );
    db.prepare("INSERT INTO conversations (id, kind, title, bot_id, created_at) VALUES (?,?,?,?,?)").run(
      convId, "dm", "Http Retry DM", botId, t
    );
    db.prepare("INSERT INTO queue_jobs (id, bot_id, conversation_id, prompt, source, status, created_at) VALUES (?,?,?,?,?,?,?)").run(
      j1, botId, convId, "http retry task", "user", "interrupted", t
    );
    db.prepare("INSERT INTO queue_jobs (id, bot_id, conversation_id, prompt, source, status, created_at) VALUES (?,?,?,?,?,?,?)").run(
      j2, botId, convId, "http dismiss task", "user", "interrupted", t
    );

    const listRes = await conversationsRouter.request("/queue/interrupted");
    expect(listRes.status).toBe(200);
    const items = (await listRes.json()) as { job: { id: string } }[];
    expect(items.some((x) => x.job.id === j1)).toBe(true);

    const retry1 = await conversationsRouter.request(`/queue/${j1}/retry`, { method: "POST" });
    expect(retry1.status).toBe(202);
    const retry2 = await conversationsRouter.request(`/queue/${j1}/retry`, { method: "POST" });
    expect(retry2.status).toBe(409);

    const dismiss1 = await conversationsRouter.request(`/queue/${j2}/dismiss`, { method: "POST" });
    expect(dismiss1.status).toBe(200);
    const dismiss2 = await conversationsRouter.request(`/queue/${j2}/dismiss`, { method: "POST" });
    expect(dismiss2.status).toBe(409);
  });

  it("a deleted bot takes its interrupted jobs with it, a job without its bot is not retried, and a pending job without its bot ends", async () => {
    const botId = `bot-gone-${uid()}`;
    const convId = `conv-gone-${uid()}`;
    const jobId = `job-gone-${uid()}`;
    const ghostBot = `bot-never-${uid()}`;
    const ghostJob = `job-ghost-${uid()}`;
    const parked = `job-parked-${uid()}`;
    const t = now();
    db.prepare("INSERT INTO bots (id, name, emoji, persona, status, created_at) VALUES (?,?,?,?,?,?)").run(
      botId, "GoneBot", "👻", "test", "paused", t
    );
    db.prepare("INSERT INTO conversations (id, kind, title, bot_id, created_at) VALUES (?,?,?,?,?)").run(
      convId, "dm", "Gone DM", botId, t
    );
    const insertJob = (id: string, bot: string, status: string): void => {
      db.prepare("INSERT INTO queue_jobs (id, bot_id, conversation_id, prompt, source, status, created_at) VALUES (?,?,?,?,?,?,?)").run(
        id, bot, convId, "leftover task", "routine", status, t
      );
    };
    insertJob(jobId, botId, "interrupted");
    insertJob(ghostJob, ghostBot, "interrupted");
    insertJob(parked, ghostBot, "pending");

    const deleted = await botsRouter.request(`/bots/${botId}`, { method: "DELETE" });
    expect(deleted.status).toBe(200);
    expect(db.prepare("SELECT COUNT(*) AS n FROM queue_jobs WHERE id=?").get(jobId)).toEqual({ n: 0 });

    expect(retryInterruptedJob(ghostJob)).toMatchObject({ ok: false, code: 409 });
    await kickQueue();
    expect(db.prepare("SELECT status FROM queue_jobs WHERE id=?").get(parked)).toEqual({ status: "error" });
  });
});
