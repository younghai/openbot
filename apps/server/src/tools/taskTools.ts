import { db } from "../db.js";
import { registerTool } from "./gateway.js";

// ---------------------------------------------------------------- task board reporting

registerTool({
  name: "task.update",
  description: "Update one of your assigned tasks: change status (backlog/doing/review/done) and leave a progress or completion note. Task ids are listed in 'Your assigned tasks' in your context.",
  parameters: {
    type: "object",
    properties: {
      taskId: { type: "string", description: "task id or its 8-char prefix from [TASK xxxx]" },
      status: { type: "string", enum: ["backlog", "doing", "review", "done"], description: "new status" },
      note: { type: "string", description: "progress note or completion summary" },
    },
    required: ["taskId"],
  },
  async execute(ctx, args) {
    const { broadcastTask, taskWithBot } = await import("../routes/tasks.js");
    const prefix = String(args.taskId ?? "").trim();
    if (!prefix) throw new Error("taskId required");
    const row = db.prepare("SELECT * FROM tasks WHERE (id=? OR substr(id,1,8)=?) AND (assignee_bot_id=? OR assignee_bot_id IS NULL)").get(prefix, prefix, ctx.bot.id) as Record<string, unknown> | undefined;
    if (!row) throw new Error(`no assignable task matching '${prefix}' for this bot`);
    const status = String(args.status ?? "");
    if (status) {
      if (!["backlog", "doing", "review", "done"].includes(status)) throw new Error(`invalid status '${status}'`);
      db.prepare("UPDATE tasks SET status=?, completed_at=?, updated_at=? WHERE id=?").run(status, status === "done" ? Date.now() : null, Date.now(), row.id as string);
    }
    const note = String(args.note ?? "");
    if (note) {
      const list = JSON.parse(String(row.activity ?? "[]")) as unknown[];
      list.push({ at: Date.now(), by: ctx.bot.name, text: note.slice(0, 500) });
      db.prepare("UPDATE tasks SET activity=?, updated_at=? WHERE id=?").run(JSON.stringify(list).slice(0, 20_000), Date.now(), row.id as string);
    }
    if (status === "done" || status === "review") {
      const { notify } = await import("../notifications.js");
      notify("task", `봇 ${ctx.bot.name}: '${String(row.title).slice(0, 60)}' ${status === "done" ? "완료" : "검토 요청"}`, note.slice(0, 200));
    }
    broadcastTask(row.id as string);
    const updated = db.prepare("SELECT * FROM tasks WHERE id=?").get(String(row.id)) as Record<string, unknown>;
    return { ok: true, task: taskWithBot(updated) };
  },
});
