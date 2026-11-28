/**
 * The policy presets, and how the active one is read back from the tool_policies rows.
 *
 * No imports on purpose: db.ts seeds those rows at boot from here, before anything else loads.
 */
export type PolicyMode = "allow" | "ask";

export interface PolicyPreset {
  id: string;
  name: string;
  description: string;
  changes: Record<string, PolicyMode>;
}

export const POLICY_PRESETS: PolicyPreset[] = [
  {
    id: "safe",
    name: "기본 (안전)",
    description: "부작용 도구(터미널·파일 쓰기·브라우저 조작·화면 캡처)는 매번 승인. 읽기 전용은 자동 허용.",
    changes: {
      "terminal.exec": "ask", "fs.write": "ask", "python.exec": "ask",
      "browser.open": "ask", "browser.click": "ask", "browser.type": "ask",
      "desktop.screenshot": "allow", "desktop.list_apps": "allow", "desktop.snapshot": "allow", "desktop.act": "ask", "browser.fetch": "allow", "search.web": "allow",
      "arxiv.search": "allow", "pubmed.search": "allow", "research.report": "ask", "ui.render": "allow",
      "knowledge.index": "allow", "knowledge.search": "allow", "knowledge.list": "allow",
      "email.send": "ask", "email.status": "allow",
      "phone.sms": "ask", "phone.call": "ask", "phone.status": "allow",
      "payment.send": "ask", "payment.status": "allow",
      "computer.request_help": "allow", "computer.request_secret": "allow",
      "ask_person": "allow", "routine.create": "allow", "routine.list": "allow", "routine.delete": "ask",
    },
  },
  {
    id: "workshop",
    name: "로컬 작업장",
    description: "워크스페이스 안 터미널·파일 쓰기 자동 허용(일상 자동화용). 브라우저 조작·화면 캡처는 승인 유지.",
    changes: {
      "terminal.exec": "allow", "fs.write": "allow", "python.exec": "allow",
      "browser.open": "ask", "browser.click": "ask", "browser.type": "ask",
      "desktop.screenshot": "allow", "desktop.list_apps": "allow", "desktop.snapshot": "allow", "desktop.act": "ask", "browser.fetch": "allow", "search.web": "allow",
      "arxiv.search": "allow", "pubmed.search": "allow", "research.report": "ask", "ui.render": "allow",
      "knowledge.index": "allow", "knowledge.search": "allow", "knowledge.list": "allow",
      "email.send": "ask", "email.status": "allow",
      "phone.sms": "ask", "phone.call": "ask", "phone.status": "allow",
      "payment.send": "ask", "payment.status": "allow",
      "computer.request_help": "allow", "computer.request_secret": "allow",
      "ask_person": "allow", "routine.create": "allow", "routine.list": "allow", "routine.delete": "ask",
    },
  },
  {
    id: "locked",
    name: "잠금 (최대 보수)",
    description: "웹 fetch·검색을 포함해 거의 모든 도구가 승인 필요. 외부 반출 우려가 있을 때.",
    changes: {
      "terminal.exec": "ask", "fs.write": "ask", "python.exec": "ask",
      "browser.open": "ask", "browser.click": "ask", "browser.type": "ask",
      "desktop.screenshot": "ask", "desktop.list_apps": "ask", "desktop.snapshot": "ask", "desktop.act": "ask", "browser.fetch": "ask", "search.web": "ask",
      "arxiv.search": "ask", "pubmed.search": "ask", "research.report": "ask", "ui.render": "allow",
      "knowledge.index": "ask", "knowledge.search": "ask", "knowledge.list": "ask",
      "email.send": "ask", "email.status": "ask",
      "phone.sms": "ask", "phone.call": "ask", "phone.status": "ask",
      "payment.send": "ask", "payment.status": "ask",
      "computer.request_help": "allow", "computer.request_secret": "allow",
      "ask_person": "allow", "routine.create": "allow", "routine.list": "allow", "routine.delete": "ask",
    },
  },
];

/**
 * The preset the tool_policies rows are an instance of; "custom" when none fits.
 *
 * Only tools that have a row count. The comparison used to require every tool of the preset to be
 * present, so a row that did not exist yet — a tool added by a later version, seeded at boot —
 * turned a locked instance into "custom", and "custom" no longer outranked a bot's own preset: a
 * workshop bot then ran terminal.exec unasked on an instance whose operator had chosen 잠금
 * (measured). With no row to compare, a tool cannot contradict the preset; it is seeded with the
 * preset's value instead.
 */
export interface PolicyRow {
  tool: string;
  mode: string;
  /** 1 when the person set this tool by hand in the 승인 Inbox (setToolPolicy) */
  explicit?: number | boolean;
}

/**
 * A tool the person set by hand is left out of the comparison: it says what they decided for that
 * one tool, not which preset the rest came from. Without this, one tool loosened on a locked
 * instance would read as "custom" — and "custom" does not outrank a bot's own preset.
 */
function byTool(rows: PolicyRow[]): Map<string, string> {
  return new Map(rows.filter((r) => !r.explicit).map((r) => [r.tool, r.mode]));
}

export function derivePolicyPreset(rows: PolicyRow[]): string {
  const modes = byTool(rows);
  for (const preset of POLICY_PRESETS) {
    if (Object.entries(preset.changes).every(([tool, mode]) => !modes.has(tool) || modes.get(tool) === mode)) return preset.id;
  }
  return "custom";
}

/** How many rows contradict a preset; 0 is a match. Used to name the closest one in a warning. */
export function presetMismatches(rows: PolicyRow[], preset: PolicyPreset): number {
  const modes = byTool(rows);
  return Object.entries(preset.changes).filter(([tool, mode]) => modes.has(tool) && modes.get(tool) !== mode).length;
}
