import { describe, it, expect } from "vitest";
import { GENUI_SPEC as spec, installedOpenUiVersion } from "../src/tools/genui-spec.js";

// 회귀: 도구 설명의 예시가 설치된 라이브러리와 달라서(BarChart(data), Table({columns, rows}))
// 모델이 그대로 따르면 빈 카드가 그려졌다. 시그니처는 이제 라이브러리에서 생성된다.
describe("ui.render spec", () => {
  it("was generated from the @openuidev/react-ui that is installed", () => {
    const installed = installedOpenUiVersion();
    if (installed === null) return; // web dependencies not installed here
    expect(spec.generatedFor).toBe(installed);
  });

  it("describes the data helpers its components take", () => {
    expect(spec.signatures.Table).toMatch(/^Table\(columns: Col\[\]\)/);
    expect(spec.signatures.BarChart).toMatch(/^BarChart\(labels: string\[\], series: Series\[\]/);
    expect(spec.signatures.Series).toBe("Series(category: string, values: number[])");
    expect(spec.signatures.Col).toMatch(/^Col\(label: string, data: any/);
  });

  it("only calls components it describes, or variables the example defines", () => {
    for (const example of spec.examples) {
      const lines = example.split("\n").filter((line) => /^\s*\w+\s*=/.test(line));
      const defined = new Set(lines.map((line) => /^\s*(\w+)\s*=/.exec(line)![1]));
      for (const line of lines) {
        const body = line.slice(line.indexOf("=") + 1);
        for (const call of body.matchAll(/(?<![\w."])([A-Z]\w*)\(/g)) {
          const name = call[1];
          expect(defined.has(name) || name in spec.signatures, `${example.split("\n")[0]}: unknown "${name}"`).toBe(true);
        }
      }
    }
  });
});
