import { afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Every unit test runs against a data directory of its own. One test file loads a module that
// opens the database as it loads, and with no directory named that was the repository's own
// data/ — the person's database. Every `pnpm test:unit` opened it and ran the schema statements
// of the day in it (measured 2026-11-29: a column that a later commit dropped is still there).
// config.ts refuses to fall back to the repository's data under vitest, so forgetting this is loud.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openbot-unit-"));
process.env.OPENBOT_DATA_DIR = dir;
process.env.OPENBOT_SECRET ??= "unit-test-secret";
const remove = (): void => fs.rmSync(dir, { recursive: true, force: true });
afterAll(remove);
process.on("exit", remove);
