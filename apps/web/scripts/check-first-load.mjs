// Fails the build when the JavaScript the first screen needs grows past a fixed budget.
//
// `@openuidev/react-ui` is 550 kB (gzip) of syntax highlighters, icons and math typesetting. One
// static import of it put all of that into the entry chunk, where it stayed unnoticed: the build
// log lists every chunk the same way, entry or not.
//
// The budget sits close to the real size on purpose. At 120 kB it let a static import of
// remark-gfm add 16 kB to the first load without a word.
// The pages after the first screen load when opened: with them in the entry it was 83 kB.
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

const BUDGET_KB = 80;
const dist = path.resolve(import.meta.dirname, "..", "dist");
const html = fs.readFileSync(path.join(dist, "index.html"), "utf8");
const entry = /<script type="module" crossorigin src="\/assets\/([^"]+)"/.exec(html)?.[1];
if (!entry) {
  console.error("[first-load] entry script not found in dist/index.html");
  process.exit(1);
}
const files = [entry, ...[...html.matchAll(/modulepreload" crossorigin href="\/assets\/([^"]+)"/g)].map((m) => m[1])];
const sizes = files.map((file) => ({ file, kb: zlib.gzipSync(fs.readFileSync(path.join(dist, "assets", file)), { level: 6 }).length / 1024 }));
const total = sizes.reduce((sum, s) => sum + s.kb, 0);
for (const s of sizes) console.log(`first load  ${s.kb.toFixed(1).padStart(7)} kB gzip  ${s.file}`);
if (total > BUDGET_KB) {
  console.error(`\n[first-load] ${total.toFixed(1)} kB gzip is over the ${BUDGET_KB} kB budget.`);
  console.error('Load @openuidev/react-ui lazily — import("@openuidev/react-ui") or React.lazy(() => import("./Component")) — not at the top of a module.');
  process.exit(1);
}
console.log(`first load  ${total.toFixed(1).padStart(7)} kB gzip  total (budget ${BUDGET_KB} kB)`);
