/**
 * What `ui.render` tells the model about OpenUI components, read from the installed library:
 * apps/web/scripts/gen-genui-spec.mjs writes genui-spec.json from it.
 *
 * Kept apart from the tool registry so a test can read the spec without opening the database.
 *
 * The spec is imported, not read from disk: a read of the file next to this module found nothing
 * in the compiled output (tsc does not copy JSON beside the sources), so `node dist/index.js`
 * failed to start while `tsx src/index.ts` — and every test — kept working.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import spec from "./genui-spec.json" with { type: "json" };

export interface GenuiSpec {
  /** @openuidev/react-ui version the signatures were read from */
  generatedFor: string;
  signatures: Record<string, string>;
  examples: string[];
}

const here = path.dirname(fileURLToPath(import.meta.url));

export const GENUI_SPEC: GenuiSpec = spec;

/** Version of @openuidev/react-ui the web app has installed; null where the web app's dependencies are absent. */
export function installedOpenUiVersion(): string | null {
  try {
    return (JSON.parse(fs.readFileSync(path.resolve(here, "../../../web/node_modules/@openuidev/react-ui/package.json"), "utf8")) as { version: string }).version;
  } catch {
    return null;
  }
}

/** A line to log when the spec is older than the installed library, else null. */
export function genuiSpecWarning(): string | null {
  const installed = installedOpenUiVersion();
  return installed && installed !== GENUI_SPEC.generatedFor
    ? `ui.render signatures were generated for @openuidev/react-ui ${GENUI_SPEC.generatedFor}, but ${installed} is installed. Run: pnpm --filter @openbot/web gen:genui`
    : null;
}
