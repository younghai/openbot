/**
 * Writes the OpenUI component signatures that the `ui.render` tool tells the model about.
 *
 * The tool description used to carry hand-written examples that did not match the installed
 * library — Table({columns, rows}) against Table([Col(...)]), BarChart(data) against
 * BarChart(labels, [Series(...)]) — so a model following them rendered empty cards. The
 * signatures now come from the library itself.
 *
 * Run after upgrading @openuidev/react-ui:   pnpm --filter @openbot/web gen:genui
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { openuiLibrary } from "@openuidev/react-ui/genui-lib";
import { openuiExamples } from "@openuidev/react-ui/genui-lib/prompt-options";

/** What the tool offers. Data helpers (Series, Col, ListItem, StepsItem) must be listed with their users. */
const NAMES = [
  "BarChart", "LineChart", "PieChart", "Series",
  "Table", "Col",
  "Card", "CardHeader", "Stack", "Callout", "TextCallout", "TextContent",
  "ListBlock", "ListItem", "Steps", "StepsItem", "CodeBlock", "Tag", "Button",
];

const components = openuiLibrary.toSpec().components;
const signatures = {};
for (const name of NAMES) {
  const entry = components[name];
  if (!entry?.signature) throw new Error(`@openuidev/react-ui has no component "${name}" — update NAMES in this script`);
  // Card's children is a union of every block; the list adds nothing a model can act on
  signatures[name] = entry.signature.replace(/children: \([^)]*\)\[\]/, "children: (component)[]");
}

const here = path.dirname(fileURLToPath(import.meta.url));
// read from disk: the package's exports map does not expose its package.json
const version = JSON.parse(fs.readFileSync(path.join(here, "../node_modules/@openuidev/react-ui/package.json"), "utf8")).version;

const out = {
  generatedFor: version,
  signatures,
  examples: [
    // the first two are the library's own, kept verbatim
    openuiExamples[0],
    openuiExamples[1],
    [
      "root = Stack([card, note])",
      "card = Card([CardHeader(\"주간 데이터\", \"10월 셋째 주\"), chart])",
      "chart = LineChart(labels, [s1])",
      "labels = [\"월\", \"화\", \"수\"]",
      "s1 = Series(\"방문\", [120, 150, 310])",
      "note = Callout(\"warning\", \"주의\", \"수요일 방문이 평소보다 2배입니다\")",
    ].join("\n"),
  ],
};

const target = path.join(here, "../../server/src/tools/genui-spec.json");
fs.writeFileSync(target, JSON.stringify(out, null, 2) + "\n");
console.log(`wrote ${path.relative(process.cwd(), target)} for @openuidev/react-ui ${version} (${NAMES.length} components, ${out.examples.length} examples)`);
