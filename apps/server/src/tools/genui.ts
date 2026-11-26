/**
 * Generative UI (OpenUI pattern): the model writes OpenUI Lang in a tool call,
 * the ChatView renders it as rich React components (charts, tables, cards).
 *
 * The component signatures and the examples the model is shown come from the installed OpenUI
 * library (see genui-spec.ts). They used to be
 * written by hand here and did not match the library — Table({columns, rows}) against
 * Table([Col(...)]), BarChart(data) against BarChart(labels, [Series(...)]) — so a model that
 * followed its own tool description rendered empty cards (measured in the browser).
 */
import { registerTool } from "./gateway.js";
import { GENUI_SPEC as SPEC, genuiSpecWarning } from "./genui-spec.js";

const warning = genuiSpecWarning();
if (warning) console.warn(`[openbot] ${warning}`);

const DESCRIPTION = [
  "Render a rich UI component (chart, table, card, callout, steps) using OpenUI Lang. Use this instead of plain text when showing data comparisons, trends, or structured findings.",
  "사용 가능한 컴포넌트 (OpenUI Lang) — 아래 시그니처 그대로 호출하고, 배열 데이터는 각각 변수로 정의하세요:",
  ...Object.values(SPEC.signatures).map((signature) => `- ${signature}`),
  "규칙:",
  "- 차트는 BarChart(labels, [Series(이름, 값들)]), 표는 Table([Col(머리글, 값들)]) 입니다 — 둘 다 열(column) 단위입니다.",
  "- Callout의 첫 인자는 종류입니다 (\"info\" | \"warning\" | \"error\" | \"success\" | \"neutral\").",
  "- Button(label): 클릭하면 라벨이 사용자 메시지로 전송되어 당신에게 돌아옵니다. \"다른 기간 분석해줘\" 같은 후속 조치 라벨로 사용하세요.",
  "- 이미지 주소는 실제 도구 결과나 사용자가 준 것만 쓰세요. 지어내지 마세요.",
  "",
  "OpenUI Lang 예시:",
  ...SPEC.examples,
].join("\n");

registerTool({
  name: "ui.render",
  description: DESCRIPTION,
  parameters: {
    type: "object",
    properties: {
      code: { type: "string", description: "OpenUI Lang code (see description for component signatures and examples)" },
    },
    required: ["code"],
  },
  async execute(_ctx, args) {
    const code = String(args.code ?? "").trim();
    if (!code) return { error: "code required" };
    if (code.length > 10_000) return { error: "code too long (max 10k chars)" };
    return { rendered: true, lang: "openui", code };
  },
});
