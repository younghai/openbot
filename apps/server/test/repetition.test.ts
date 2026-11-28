import { describe, it, expect } from "vitest";
import { repeating } from "../src/agent/repetition.js";

// 회귀: 차트를 부탁하자 qwen2.5:14b가 답변 안에 인라인 이미지(base64)를 넣고 같은 64자(글자 13종)를 92번,
// 4,389 프레임 동안 반복했다(실측 2026-11-28). 180초 뒤에야 포기했다. 아래 블록은 캡처에서 읽은 그것이다.
describe("repeating", () => {
  const BLOCK = "NjQuMCw2MC4wIEwxNjQuMCwxNi4wIEwxNjQuMCw2MC4wIEwxNjQuMCw4MC4wIEwx";
  const intro =
    "월별 매출 합계를 계산한 결과, 2026년 1월부터 3월까지의 매출이 각각 165.0, 185.0, 205.0입니다. 이를 바탕으로 막대 차트를 그릴 수 있습니다.\n\n" +
    "![월별 매출 합계 막대 차트](data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHdpZHRoPSIyMDAiIGhlaWdodD0iMjAwIj4KICA8ZGVmcz4K";

  it("is true once the same block has run for the span, and not before", () => {
    expect(repeating(intro + BLOCK.repeat(6))).toBe(false); // 384 characters of it
    expect(repeating(intro + BLOCK.repeat(7))).toBe(true); // 448: at the speed it came, about 25 s in
    expect(repeating(intro + BLOCK.repeat(92))).toBe(true); // the run that was measured
  });

  it("is false for a single long block, however long", () => {
    // the first block must not count as a repeat of itself (it used to when its length was the span)
    expect(repeating(intro + BLOCK.repeat(1))).toBe(false);
    expect(repeating(BLOCK.padEnd(400, "z"))).toBe(false);
  });

  it("is not a table's separator row, a rule of dashes, or a row of zeros", () => {
    expect(repeating("| 월 | 매출 |\n" + "|---|".repeat(400) + "\n")).toBe(false);
    expect(repeating("결과는 다음과 같습니다.\n\n" + "-".repeat(2000))).toBe(false);
    expect(repeating("const zeros = [" + "0,0,0,0,0,0,0,0,0,0,".repeat(200) + "];")).toBe(false);
    expect(repeating("=".repeat(1500))).toBe(false);
    expect(repeating("<svg>" + "        ".repeat(500) + "</svg>")).toBe(false);
  });

  it("is not prose that goes on, code with varying lines, or a base64 blob that goes on being different", () => {
    const sentences = [
      "월별 매출 합계는 1월 165, 2월 185, 3월 205입니다.",
      "전체 합계는 555이고, 월평균은 185입니다.",
      "서울 지역이 부산보다 세 배가량 큽니다.",
      "3월이 가장 높았고 1월이 가장 낮았습니다.",
      "계산은 csv 모듈로 직접 했고 결과는 표와 같습니다.",
    ];
    expect(repeating(sentences.map((s, i) => `${i + 1}. ${s} `).join("").repeat(8))).toBe(false);
    const code = Array.from({ length: 80 }, (_, i) => `    assert_eq!(sum(${i}), ${i * 3});\n    assert_eq!(twice(${i}), ${i * 2});\n`).join("");
    expect(repeating(code)).toBe(false);
    let seed = 12345;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) % 64);
    const blob = Array.from({ length: 2000 }, () => "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"[rnd()]).join("");
    expect(repeating(intro + blob)).toBe(false);
  });

  it("is false for short text, whatever is in it", () => {
    expect(repeating("")).toBe(false);
    expect(repeating(BLOCK)).toBe(false);
    expect(repeating(BLOCK.repeat(4))).toBe(false);
  });
});
