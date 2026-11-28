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

let ddgMode: "ok" | "blocked" | "empty" | "down" = "blocked";
let wikiMode: "ok" | "down" = "ok";
// Wikipedia answers only once the query is exactly this, like an engine that matches every word
let wikiAnswersOnly: string | null = null;
// or with a different page set per exact query
let wikiReplies: Record<string, object> | null = null;
let newsMode: "ok" | "down" = "ok";

// what Wikipedia ranks first for a model's "subject, then what to do with it" query (measured
// 2026-11-28: "Communication protocol" and "Real-Time Object-Oriented Modeling")
const WIKI_OFF_SUBJECT = {
  query: {
    pages: {
      "21": { index: 1, title: "Communication protocol", extract: "A communication protocol is a system of rules for exchanging messages.", fullurl: "https://en.wikipedia.org/wiki/Communication_protocol" },
      "22": { index: 2, title: "Summary", extract: "A summary is a short account of something longer.", fullurl: "https://en.wikipedia.org/wiki/Summary" },
    },
  },
};

const threeDaysAgo = new Date(Date.now() - 3 * 86_400_000);
// the shape of Google News' search feed (trimmed)
const NEWS_RSS = `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel><title>"AI news" - Google News</title>
<item><title>AI labs sitting on &quot;bombshell&quot; revelations</title><link>https://news.google.com/rss/articles/CBMi1?oc=5</link><guid isPermalink="true">https://news.google.com/rss/articles/CBMi1?oc=5</guid><pubDate>${new Date(Date.now() - 3 * 3_600_000).toUTCString()}</pubDate><description>&lt;a href="https://news.google.com/rss/articles/CBMi1"&gt;AI labs&lt;/a&gt;</description><source url="https://www.example.com">Example News</source></item>
<item><title>German software firm SAP is reportedly cutting jobs</title><link>https://news.google.com/rss/articles/CBMi2?oc=5</link><pubDate>${threeDaysAgo.toUTCString()}</pubDate><source url="https://www.example.de">Beispiel Zeitung</source></item>
<item><title>No link in this one</title><pubDate>${threeDaysAgo.toUTCString()}</pubDate></item>
</channel></rss>`;

const asked: string[] = [];
const wikiAsks: string[] = [];
const newsAsks: string[] = [];
const server = http.createServer((req, res) => {
  const url = new URL(req.url ?? "/", "http://local");
  asked.push(url.pathname);
  if (url.pathname === "/ddg/html/") {
    if (ddgMode === "down") { req.socket.destroy(); return; } // the connection itself fails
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
    const reply = wikiReplies ? wikiReplies[search] ?? { batchcomplete: "" } : wikiAnswersOnly === null || search === wikiAnswersOnly ? WIKI_OK : { batchcomplete: "" };
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(reply));
    return;
  }
  if (url.pathname === "/news/rss/search") {
    if (newsMode === "down") { res.writeHead(500); res.end("nope"); return; }
    newsAsks.push(`${url.searchParams.get("q")}|${url.searchParams.get("hl")}`);
    res.writeHead(200, { "content-type": "application/rss+xml" });
    res.end(NEWS_RSS);
    return;
  }
  res.writeHead(404); res.end();
});

let bases: SearchBases;

beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  bases = { duckduckgo: `${origin}/ddg/html/`, wikipedia: (lang) => `${origin}/${lang}/w/api.php`, news: () => `${origin}/news/rss/search` };
});
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));
beforeEach(() => { asked.length = 0; wikiAsks.length = 0; newsAsks.length = 0; ddgMode = "blocked"; wikiMode = "ok"; wikiAnswersOnly = null; wikiReplies = null; newsMode = "ok"; });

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

  // 회귀: 실제 엔진에서 curl이 실패(시간 초과)하자 검색 전체가 오류로 끝났고, 답해 줄 수 있는 다른
  // 출처들은 묻지도 않았다. 답이 없다는 것도 결과가 없다는 것이다.
  it("falls back to Wikipedia when the connection to DuckDuckGo fails outright", async () => {
    ddgMode = "down";
    const out = await webSearch("model context protocol", bases);
    expect(out.source).toBe("wikipedia");
    if (out.source !== "wikipedia") return;
    expect(out.results.map((r) => r.title)).toEqual(["Model Context Protocol", "Agent2Agent"]);
    expect(out.note).toMatch(/연결하지 못했습니다/);
    expect(asked.filter((p) => p.endsWith("/w/api.php"))).toHaveLength(1);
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

  // Something coming back is not the right thing coming back. A model writes "subject, then what
  // to do with it", Wikipedia ranks articles about the last words, and the first hit for
  // "Model Context Protocol definition summary" was "Communication protocol" — the model concluded
  // the protocol had no definition (measured with qwen2.5:14b).
  it("asks again without the sentence's tail when the first hit does not name the subject, and puts the subject first", async () => {
    wikiReplies = {
      "Model Context Protocol definition summary": WIKI_OFF_SUBJECT,
      "Model Context Protocol definition": WIKI_OFF_SUBJECT,
      "Model Context Protocol": WIKI_OK,
    };
    const out = await webSearch("Model Context Protocol definition summary", bases);
    expect(out.source).toBe("wikipedia");
    if (out.source !== "wikipedia") return;
    expect(wikiAsks).toEqual(["Model Context Protocol definition summary", "Model Context Protocol definition", "Model Context Protocol"]);
    expect(out.results.map((r) => r.title)).toEqual(["Model Context Protocol", "Communication protocol", "Agent2Agent", "Summary"]);
    expect(out.results[0]).toMatchObject({ url: "https://en.wikipedia.org/wiki/Model_Context_Protocol" });
  });

  it("asks once when the first hit names the query", async () => {
    const out = await webSearch("Model Context Protocol", bases);
    expect(out.source).toBe("wikipedia");
    expect(wikiAsks).toEqual(["Model Context Protocol"]);
  });

  it("stops shedding the tail after the same bounded number of tries", async () => {
    const out = await webSearch("alpha beta gamma delta epsilon zeta", bases);
    expect(wikiAsks).toEqual(["alpha beta gamma delta epsilon zeta", "alpha beta gamma delta epsilon", "alpha beta gamma delta", "alpha beta gamma", "alpha beta"]);
    expect(out.source).toBe("wikipedia");
  });

  it("reads a Korean particle as part of the sentence, not of the word", async () => {
    wikiReplies = { "대한민국 대통령은": { query: { pages: { "1": { index: 1, title: "대한민국의 대통령", extract: "대한민국의 대통령은 행정부의 수반이다.", fullurl: "https://ko.wikipedia.org/wiki/대한민국의_대통령" } } } } };
    const out = await webSearch("대한민국 대통령은", bases);
    expect(out.results[0]?.title).toBe("대한민국의 대통령");
    expect(wikiAsks).toEqual(["대한민국 대통령은"]);
  });

  // From an address DuckDuckGo had blocked, a news question could only reach an encyclopedia.
  it("answers a news question from the news feed, with publisher and time, without asking the encyclopedia", async () => {
    const out = await webSearch("AI 오늘 뉴스", bases);
    expect(out.source).toBe("google-news");
    if (out.source !== "google-news") return;
    expect(newsAsks).toEqual(["AI 오늘 뉴스|ko"]);
    expect(out.results).toHaveLength(2);
    expect(out.results[0]).toMatchObject({ title: 'AI labs sitting on "bombshell" revelations', url: "https://news.google.com/rss/articles/CBMi1?oc=5" });
    expect(out.results[0].snippet).toMatch(/^Example News · \d+시간 전$/);
    expect(out.results[1].snippet).toBe(`Beispiel Zeitung · ${threeDaysAgo.toISOString().slice(0, 10)}`);
    expect(asked.some((p) => p.endsWith("/w/api.php"))).toBe(false);
    expect(out.note).toMatch(/Google 뉴스/);
  });

  it("asks the English edition of the news feed for a query without Hangul", async () => {
    await webSearch("latest AI news", bases);
    expect(newsAsks).toEqual(["latest AI news|en-US"]);
  });

  it("falls back to the encyclopedia when the news feed cannot be reached", async () => {
    newsMode = "down";
    const out = await webSearch("AI news", bases);
    expect(out.source).toBe("wikipedia");
  });

  it("does not ask the news feed for a question that is not about news, nor when DuckDuckGo answered", async () => {
    await webSearch("model context protocol", bases);
    ddgMode = "ok";
    await webSearch("AI news", bases);
    expect(newsAsks).toEqual([]);
  });
});
