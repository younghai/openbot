import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const webModules = path.resolve(here, "../../web/node_modules");
const real = (p: string): string => {
  try {
    return fs.realpathSync(p);
  } catch {
    return "";
  }
};

// apps/web declares remark-gfm at the exact version @openuidev/react-ui already resolves, so both
// importers share one copy and the plugin costs the bundle nothing. If a library bump moves ahead
// of that pin, the app would bundle the plugin twice without a word — this fails instead.
describe("web dependencies", () => {
  it.skipIf(!fs.existsSync(webModules))("remark-gfm is the same physical copy for the app and for @openuidev/react-ui", () => {
    const app = real(path.join(webModules, "remark-gfm"));
    // the library's dependencies sit beside it in the pnpm virtual store, not inside the package
    const libraryDir = path.dirname(real(path.join(webModules, "@openuidev/react-ui")));
    const library = real(path.join(path.dirname(libraryDir), "remark-gfm"));
    expect(app).not.toBe("");
    expect(library).toBe(app);
  });
});
