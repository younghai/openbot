import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { filesRouter } from "../src/routes/files.js";
import { defaultTeamComputer, workspaceFor } from "../src/computers/index.js";

describe("file optimistic revision conflict check", () => {
  it("rejects stale PUT with 409 conflict unless force=true, and creates parent folders", async () => {
    const createRes = await filesRouter.request("/files/content", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ scope: "workspace", path: "notes/draft.md", content: "# v1" }),
    });
    expect(createRes.status).toBe(200);
    const created = (await createRes.json()) as { ok: boolean; mtimeMs: number };
    expect(created.ok).toBe(true);
    expect(typeof created.mtimeMs).toBe("number");

    const getRes = await filesRouter.request("/files/content?scope=workspace&path=notes%2Fdraft.md");
    expect(getRes.status).toBe(200);
    const loaded = (await getRes.json()) as { content: string; mtimeMs: number };
    expect(loaded.content).toBe("# v1");

    // Simulate a bot modifying the same file on disk with a newer mtime
    const filePath = path.join(workspaceFor(defaultTeamComputer()), "notes/draft.md");
    fs.writeFileSync(filePath, "# v2 by bot", "utf8");
    const newer = new Date(loaded.mtimeMs + 5000);
    fs.utimesSync(filePath, newer, newer);

    // Stale save with old expectedMtimeMs must fail with 409 and preserve bot edit
    const conflictRes = await filesRouter.request("/files/content", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        scope: "workspace",
        path: "notes/draft.md",
        content: "# stale user draft",
        expectedMtimeMs: loaded.mtimeMs,
      }),
    });
    expect(conflictRes.status).toBe(409);
    const conflictBody = (await conflictRes.json()) as { conflict: boolean };
    expect(conflictBody.conflict).toBe(true);
    expect(fs.readFileSync(filePath, "utf8")).toBe("# v2 by bot");

    // Explicit force overwrite succeeds
    const forceRes = await filesRouter.request("/files/content", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        scope: "workspace",
        path: "notes/draft.md",
        content: "# user resolved",
        expectedMtimeMs: loaded.mtimeMs,
        force: true,
      }),
    });
    expect(forceRes.status).toBe(200);
    expect(fs.readFileSync(filePath, "utf8")).toBe("# user resolved");
  });
});
