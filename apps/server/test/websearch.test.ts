import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { webSearch, type SearchBases } from "../src/tools/websearch.js";

// 회귀: DuckDuckGo가 한 주소의 연속 요청에 사람-확인 페이지(HTTP 202)로 답하기 시작하면 모든
// 검색이 조용히 0건이었고, 모델은 차단인지 검색어가 틀린 건지 알 길이 없어 검색어만 바꿔 재시도했다.
// 이제 아무 것도 못 받으면 Wikipedia로 대체하고 출처를 밝힌다. 두 엔진 다 로컬 서버로 흉내 낸다.

const DDG_OK = `
<div class="result results_links">
  <h2 class="result__title"><a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fmodelcontextprotocol.io%2Fdocs&amp;rut=abc">Model Context Protocol <b>Docs</b></a></h2>
  <a class="result__snippet" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fmodelcontextprotocol.io%2Fdocs">The <b>open standard</b> for &quot;connecting AI assistants&quot; to data.</a>
</div>
<div class="result results_links">
  <h2 class="result__title"><a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fmodelcontextprotocol.io%2Fintro">Same domain, dropped</a></h2>
  <a class="result__snippet" href="#">same domain snippet</a>
</div>
<div class="result results_links">
  <h2 class="result__title"><a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fwww.anthropic.com%2Fresearch">Anthropic research</a></h2>
  <a class="result__snippet" href="#">Anthropic snippet</a>
</div>`;

// what DuckDuckGo served this project's test runs on 2026-11-26 (trimmed)
const DDG_HUMAN_CHECK = `
<div class="anomaly-modal__box">
  <div class="anomaly-modal__title">DuckDuckGo</div>
  <p>Unfortunately, bots use DuckDuckGo too. Please complete the following challenge to confirm this search was made by a human.</p>
  <p>Select all squares containing a duck:</p>
  <form class="challenge-form"><button class="anomaly-modal__submit challenge-submit">Submit</button></form>
</div>`;

const WIKI_OK = {
  query: {
    pages: {
      "11": { index: 2, title: "Agent2Agent", extract: "Agent2Agent (A2A) is an open protocol.\nIt lets agents talk.", fullurl: "https://en.wikipedia.org/wiki/Agent2Agent" },
      "7": { index: 1, title: "Model Context Protocol", extract: "The Model Context Protocol (MCP) is an open standard.", fullurl: "https://en.wikipedia.org/wiki/Model_Context_Protocol" },
    },
  },
};

let ddgMode: "ok" | "blocked" | "empty" = "blocked";
let wikiMode: "ok" | "down" = "ok";
// Wikipedia answers only once the query is exactly this, like an engine that matches every word
let wikiAnswersOnly: string | null = null;
const asked: string[] = [];
const wikiAsks: string[] = [];
const server = http.createServer((req, res) => {
  const url = new URL(req.url ?? "/", "http://local");
  asked.push(url.pathname);
  if (url.pathname === "/ddg/html/") {
    if (ddgMode === "ok") { res.writeHead(200, { "content-type": "text/html" }); res.end(DDG_OK); return; }
    // the real page comes with 202, which fetch counts as ok
    res.writeHead(ddgMode === "blocked" ? 202 : 200, { "content-type": "text/html" });
    res.end(ddgMode === "blocked" ? DDG_HUMAN_CHECK : "<html><body>No results.</body></html>");
    return;
  }
  if (url.pathname.endsWith("/w/api.php")) {
    if (wikiMode === "down") { res.writeHead(500); res.end("nope"); return; }
    const search = url.searchParams.get("gsrsearch") ?? "";
    wikiAsks.push(search);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(wikiAnswersOnly === null || search === wikiAnswersOnly ? WIKI_OK : { batchcomplete: "" }));
    return;
  }
  res.writeHead(404); res.end();
});

let bases: SearchBases;

beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  bases = { duckduckgo: `${origin}/ddg/html/`, wikipedia: (lang) => `${origin}/${lang}/w/api.php` };
});
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));
beforeEach(() => { asked.length = 0; wikiAsks.length = 0; ddgMode = "blocked"; wikiMode = "ok"; wikiAnswersOnly = null; });

// The engine is asked through fetch first and then through the system curl; a no-result first
// pass only counts once curl has answered too, so those cases need the binary.
const hasCurl = await promisify(execFile)("curl", ["--version"]).then(() => true, () => false);
const needsCurl = hasCurl ? describe : describe.skip;

describe("webSearch", () => {
  it("returns DuckDuckGo results, unwrapped and one per domain, without asking Wikipedia", async () => {
    ddgMode = "ok";
    const out = await webSearch("model context protocol", bases);
    expect(out.source).toBe("duckduckgo");
    if (out.source !== "duckduckgo") return; // narrowing
    expect(out.results.map((r) => r.url)).toEqual(["https://modelcontextprotocol.io/docs", "https://www.anthropic.com/research"]);
    expect(out.results[0]).toMatchObject({ title: "Model Context Protocol Docs", snippet: 'The open standard for "connecting AI assistants" to data.' });
    expect(asked.some((p) => p.endsWith("/w/api.php"))).toBe(false);
  });
});

needsCurl("webSearch when DuckDuckGo gives nothing", () => {
  it("falls back to Wikipedia and names the block and the source", async () => {
    const out = await webSearch("model context protocol", bases);
    expect(out.source).toBe("wikipedia");
    if (out.source !== "wikipedia") return;
    expect(out.results.map((r) => r.title)).toEqual(["Model Context Protocol", "Agent2Agent"]);
    expect(out.results[0].url).toBe("https://en.wikipedia.org/wiki/Model_Context_Protocol");
    expect(out.results[1].snippet).toBe("Agent2Agent (A2A) is an open protocol. It lets agents talk.");
    expect(out.note).toMatch(/차단/);
    expect(out.note).toMatch(/Wikipedia/);
    // both engines were asked, through fetch and then curl
    expect(asked.filter((p) => p === "/ddg/html/")).toHaveLength(2);
  });

  it("asks the Korean Wikipedia for a Hangul query and the English one otherwise", async () => {
    await webSearch("브레인 인터페이스", bases);
    expect(asked.filter((p) => p.endsWith("/w/api.php"))).toEqual(["/ko/w/api.php"]);
    asked.length = 0;
    await webSearch("brain interface", bases);
    expect(asked.filter((p) => p.endsWith("/w/api.php"))).toEqual(["/en/w/api.php"]);
  });

  it("reports a block, with nothing, and tells the model that rewording the query will not help", async () => {
    wikiMode = "down";
    const out = await webSearch("model context protocol", bases);
    expect(out).toMatchObject({ blocked: true, results: [] });
    expect(out.note).toMatch(/차단/);
    expect(out.note).toMatch(/검색어를 바꿔 다시 호출해도/);
  });

  it("does not call an empty answer a block", async () => {
    ddgMode = "empty";
    wikiMode = "down";
    const out = await webSearch("zzqxj wordthatdoesnotexist", bases);
    expect(out.results).toEqual([]);
    expect(out.blocked).toBeUndefined();
    expect(out.note).not.toMatch(/차단/);
  });

  // Wikipedia matches every word: a question sent as a sentence ("X 이 뭐야") found nothing there
  // either (measured), so the fallback has to shed the sentence, shortest word first.
  it("drops the shortest words of a sentence until Wikipedia answers", async () => {
    wikiAnswersOnly = "model context protocol";
    const out = await webSearch("model context protocol 이 뭐야", bases);
    expect(out.source).toBe("wikipedia");
    expect(wikiAsks).toEqual(["model context protocol 이 뭐야", "model context protocol 뭐야", "model context protocol"]);
  });

  it("stops shedding words after a bounded number of tries", async () => {
    wikiAnswersOnly = "never matches";
    const out = await webSearch("a bb ccc dddd eeee ffff gggg hhhh iiii", bases);
    expect(wikiAsks).toHaveLength(5);
    expect(out).toMatchObject({ blocked: true, results: [] });
  });
});
