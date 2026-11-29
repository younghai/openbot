import { describe, it, expect } from "vitest";
import { subjectOf, looksLikeQuery, cleanQuery } from "../src/agent/lookupQuery.js";

// 회귀: 검색을 대신 실행할 때 모델에게 "검색어만 써달라" 했더니 두 문장과 지어낸 출처 주소를 돌려줬고,
// 그것이 그대로 검색어가 되어 아무것도 찾지 못했다(실측). 주제는 사람의 말에서 먼저 읽는다.
describe("subjectOf", () => {
  it("is what comes before the request: the thing named, without the particle", () => {
    expect(subjectOf("Model Context Protocol이 무엇인지 웹에서 검색해서 세 문장으로 요약해줘. 마지막 줄에 참고한 출처 URL을 적어줘.")).toBe("Model Context Protocol");
    expect(subjectOf("Rust 언어의 소유권(ownership) 개념을 검색해서 두 문장으로 설명해줘.")).toBe("Rust 언어의 소유권(ownership) 개념");
    expect(subjectOf("AI 오늘 뉴스 알려줘")).toBe("AI 오늘 뉴스");
    expect(subjectOf("quantum computing 최신 동향 검색해줘")).toBe("quantum computing 최신 동향");
    expect(subjectOf("what is the Model Context Protocol? search and cite")).toBe("the Model Context Protocol");
    expect(subjectOf("quantum error correction: look up the 2025 milestones")).toBe("quantum error correction");
  });

  it("is a quoted phrase when there is one", () => {
    expect(subjectOf('"hello world"가 무슨 뜻이야? 검색해줘')).toBe("hello world");
    expect(subjectOf("Find me pages about “소유권 이동” and summarize")).toBe("소유권 이동");
  });

  it("is nothing when the request names no subject", () => {
    expect(subjectOf("검색해줘")).toBe("");
    expect(subjectOf("")).toBe("");
  });
});

// 회귀: 모델이 쓴 검색어에 도구 이름이 붙어 있어서 그것이 그대로 검색엔진에 나갔다(실측).
describe("cleanQuery", () => {
  it("takes the tool's name off the front, and leaves a query alone", () => {
    expect(cleanQuery("search.web Model Context Protocol")).toBe("Model Context Protocol");
    expect(cleanQuery("browser.fetch https://example.com")).toBe("https://example.com");
    expect(cleanQuery("search.web")).toBe("search.web");
    expect(cleanQuery("Model Context Protocol definition")).toBe("Model Context Protocol definition");
    expect(cleanQuery("web assembly basics")).toBe("web assembly basics");
  });
});

describe("looksLikeQuery", () => {
  it("refuses the two sentences with a source that the model wrote for a query", () => {
    expect(looksLikeQuery("Model Context Protocol은 모델이 사용자와 상호작용할 때 필요한 맥락 정보를 정의하는 프레임워크입니다. 이 프로토콜은 모델의 성능을 향상시키고 사용자 경험을 개선하기 위해 설계되었습니다. [출처](https://www.example.com/model-context-protocol)")).toBe(false);
  });

  it("accepts a few words", () => {
    expect(looksLikeQuery("Model Context Protocol definition")).toBe(true);
    expect(looksLikeQuery("Rust ownership")).toBe(true);
    expect(looksLikeQuery('"소유권 이동"')).toBe(true);
  });

  it("refuses a second sentence, a link, and nothing", () => {
    expect(looksLikeQuery("MCP is a protocol. It connects models to tools.")).toBe(false);
    expect(looksLikeQuery("https://en.wikipedia.org/wiki/Model_Context_Protocol")).toBe(false);
    expect(looksLikeQuery("")).toBe(false);
    expect(looksLikeQuery("one two three four five six seven eight nine ten eleven twelve thirteen")).toBe(false);
  });
});
