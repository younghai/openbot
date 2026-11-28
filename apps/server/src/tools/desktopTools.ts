import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { MEDIA_DIR } from "../config.js";
import { registerTool } from "./gateway.js";
const execFileP = promisify(execFile);

// ---------------------------------------------------------------- graphical desktop (macOS)

registerTool({
  name: "desktop.screenshot",
  description: "Capture a screenshot of the computer's graphical desktop (macOS). Returns a media path viewable in chat.",
  parameters: { type: "object", properties: {} },
  async execute(_ctx, _args) {
    if (process.platform !== "darwin") {
      throw new Error(`desktop.screenshot is implemented for macOS; this computer is ${process.platform}`);
    }
    fs.mkdirSync(MEDIA_DIR, { recursive: true });
    const rel = `screenshot-${Date.now()}.png`;
    const file = path.join(MEDIA_DIR, rel);
    try {
      await execFileP("screencapture", ["-x", "-t", "png", file], { timeout: 15_000 });
    } catch (err) {
      throw new Error(`screencapture failed (Screen Recording permission may be missing): ${err instanceof Error ? err.message : String(err)}`);
    }
    const stat = await fsp.stat(file);
    return { mediaPath: `/api/media/${rel}`, bytes: stat.size };
  },
});
