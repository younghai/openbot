/**
 * Keyless web search behind `search.web`.
 *
 * DuckDuckGo's HTML endpoint needs no API key, but it answers a burst of requests from one
 * address with a human-check page ("Select all squares containing a duck", HTTP 202 — measured
 * while running this project's own test matrix). From then on every search came back empty, with
 * nothing to tell a blocked engine from a query with no hits, so a model kept rewording the query.
 *
 * A search that gets nothing from DuckDuckGo now falls back to two sources that do not challenge,
 * and the result says which one answered: Google News' feed for a question about news (headlines,
 * publisher, time), and Wikipedia's search API for everything else. Wikipedia is an encyclopedia:
 * good for "what is X", no use for news.
 *
 * No DB import — the unit tests call these against a local HTTP server.
 */
import crypto from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { VERSION } from "../config.js";

const execFileP = promisify(execFile);

export interface SearchHit {
  title: string;
  url: string;
  snippet: string;
}

interface Page {
  index?: number;
  title?: string;
  extract?: string;
  fullurl?: string;
}

export type SearchOutcome =
  | { query: string; source: "parallel" | "duckduckgo" | "wikipedia" | "google-news"; results: SearchHit[]; note?: string }
  | { query: string; results: []; note: string; blocked?: true };

export interface ParallelSearchConfig {
  url: string;
  apiKey?: string;
}

export interface SearchBases {
  duckduckgo: string;
  wikipedia(lang: string): string;
  news(lang: "ko" | "en"): string;
  parallel?: ParallelSearchConfig;
}

const DEFAULT_PARALLEL_URL = "https://search.parallel.ai/mcp";

const DEFAULT_BASES: SearchBases = {
  duckduckgo: "https://html.duckduckgo.com/html/",
  wikipedia: (lang) => `https://${lang}.wikipedia.org/w/api.php`,
  news: () => "https://news.google.com/rss/search",
};

const langOf = (query: string): "ko" | "en" => (/[가-힣]/.test(query) ? "ko" : "en");

// Wikimedia asks for a User-Agent that identifies the software and a way to reach its operator.
const WIKIPEDIA_UA = "OpenBot/1.0 (self-hosted bot platform; https://github.com/younghai/openbot)";

function decodeEntities(s: string): string {
  return s
    .replace(/<[^>]+>/g, "")
    .replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"').replace(/&#x27;|&#39;/g, "'").replace(/&nbsp;/g, " ")
    .replace(/&#(\d+);/g, (_, d: string) => String.fromCharCode(Number(d)))
    .replace(/\s+/g, " ")
    .trim();
}

/** DuckDuckGo's human-check page instead of results. The sentence is shown to the visitor, so it
 *  outlives the markup; the class name covers the minutes the page takes to render it. */
function isHumanCheck(html: string): boolean {
  return html.includes("anomaly-modal") || html.includes("Unfortunately, bots use DuckDuckGo");
}

/**
 * DuckDuckGo html endpoint. Node's fetch fingerprint gets an anomaly page from
 * DDG (measured), so an empty first pass falls back to the system curl binary.
 */
async function ddgHtml(query: string, base: string): Promise<{ html: string; blocked: boolean }> {
  const url = `${base}?q=${encodeURIComponent(query)}`;
  const headers = {
    "user-agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36",
    "accept-language": "ko,en;q=0.8",
  };
  try {
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(15_000) });
    if (res.ok) {
      const text = await res.text();
      if (text.includes("result__a")) return { html: text, blocked: false };
    }
  } catch {
    // fall through to curl
  }
  try {
    const { stdout } = await execFileP("curl", ["-s", "--max-time", "15", "-A", headers["user-agent"], "-H", `accept-language: ${headers["accept-language"]}`, url], { timeout: 20_000, maxBuffer: 5 * 1024 * 1024 });
    return { html: stdout, blocked: isHumanCheck(stdout) };
  } catch (err) {
    throw new Error(`search failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function ddgResults(html: string): SearchHit[] {
  const snippets: string[] = [];
  const snipRe = /class="result__snippet"[^>]*>([\s\S]*?)<\/a>/g;
  let sm: RegExpExecArray | null;
  while ((sm = snipRe.exec(html)) && snippets.length < 8) snippets.push(decodeEntities(sm[1]));
  const linkRe = /<a[^>]*class="result__a"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g;
  const results: SearchHit[] = [];
  let m: RegExpExecArray | null;
  let i = 0;
  while ((m = linkRe.exec(html)) && results.length < 6) {
    let url = m[1].replace(/&amp;/g, "&");
    const uddg = /[?&]uddg=([^&]+)/.exec(url);
    if (uddg) url = decodeURIComponent(uddg[1]);
    const title = decodeEntities(m[2]);
    if (title && url.startsWith("http")) results.push({ title: title.slice(0, 160), url, snippet: (snippets[i] ?? "").slice(0, 240) });
    i++;
  }
  // rank: one result per domain (keep the first), so six results cover six sources
  const seenDomains = new Set<string>();
  return results.filter((r) => {
    try {
      const host = new URL(r.url).hostname.replace(/^www\./, "");
      if (seenDomains.has(host)) return false;
      seenDomains.add(host);
      return true;
    } catch {
      return false;
    }
  });
}

/** One call: search is the generator, so each hit comes back with its canonical URL and the
 *  first two sentences of the article — more useful to a model than a match fragment. */
async function wikipediaPages(search: string, lang: string, base: SearchBases["wikipedia"]): Promise<Page[]> {
  const url = `${base(lang)}?action=query&format=json&utf8=1&generator=search&gsrlimit=6&gsrsearch=${encodeURIComponent(search)}&prop=extracts|info&exintro=1&explaintext=1&exsentences=2&exlimit=6&inprop=url`;
  const res = await fetch(url, { headers: { "user-agent": WIKIPEDIA_UA, accept: "application/json" }, signal: AbortSignal.timeout(8_000) });
  if (!res.ok) throw new Error(`wikipedia HTTP ${res.status}`);
  // pages is keyed by page id, so it arrives in object-key order; `index` is the search rank
  const body = (await res.json()) as { query?: { pages?: Record<string, Page> } } | null;
  return Object.values(body?.query?.pages ?? {}).sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
}

/** How often Wikipedia is asked again for one search, at most. */
const RELAX_STEPS = 4;

/** The word without what a sentence adds to it: punctuation, and a Korean particle ("대통령은"
 *  is 대통령). A title naming the word names it without these. */
function stem(word: string): string {
  const bare = word.toLowerCase().replace(/[?!.,]+$/, "").replace(/(?:으로|에서|부터|까지|처럼|보다|은|는|이|가|을|를|의|에|로|도|만|과|와|랑)$/, "");
  return bare.length >= 2 ? bare : word.toLowerCase();
}

/** How much of the query a page's title carries; the two sentences under it break a tie. */
function rankBy(words: string[]): (a: Page, b: Page) => number {
  const inTitle = (p: Page) => words.filter((w) => (p.title ?? "").toLowerCase().includes(w)).length;
  const inExtract = (p: Page) => words.filter((w) => (p.extract ?? "").toLowerCase().includes(w)).length;
  return (a, b) => 2 * inTitle(b) + inExtract(b) - (2 * inTitle(a) + inExtract(a));
}

/**
 * Wikipedia matches every word of a query, so a question sent as a sentence ("X 이 뭐야", "what is
 * X") finds nothing — measured: "model context protocol" had 6 hits, the same words with "이 뭐야"
 * had 0. When nothing comes back, the shortest word is dropped and it is asked again, as before.
 *
 * Something coming back is not the same as the right thing coming back. A model writes its query
 * as the subject and then what to do with it ("Model Context Protocol definition summary"), and
 * Wikipedia ranks articles about the last words: that query's first hit was "Communication
 * protocol" (measured), and the model concluded the protocol had no definition. So the first hit
 * has to name the query; until one does, the last word is dropped and the shorter query asked as
 * well. Nothing found is thrown away: every page from every ask is kept, and the order is decided
 * here by what the titles carry.
 */
async function wikipediaResults(query: string, base: SearchBases["wikipedia"]): Promise<SearchHit[]> {
  const lang = langOf(query);
  let words = query.split(/\s+/).map(stem).filter(Boolean);
  let asked = query.split(/\s+/).filter(Boolean);
  const found: Page[] = [];
  const seen = new Set<string>();
  for (let step = 0; ; step++) {
    const pages = await wikipediaPages(asked.join(" "), lang, base);
    for (const p of pages) {
      if (p.fullurl && !seen.has(p.fullurl)) {
        seen.add(p.fullurl);
        found.push(p);
      }
    }
    const first = pages.find((p) => p.title && p.fullurl);
    const namesQuery = Boolean(first) && asked.every((w) => (first!.title as string).toLowerCase().includes(stem(w)));
    // with an answer in hand: stop once it names the query, or too few words are left to shed one;
    // with none: keep shedding down to a single word, as before
    if (step === RELAX_STEPS || (found.length ? namesQuery || asked.length < 3 : asked.length < 2)) {
      // ranked by what the query that named the subject asked for: the sentence's tail is not it
      if (namesQuery) words = asked.map(stem).filter(Boolean);
      break;
    }
    // off the subject: the sentence's tail goes first; nothing at all: the shortest word does
    const drop = found.length ? asked.length - 1 : asked.reduce((min, w, i) => (w.length < asked[min].length ? i : min), 0);
    asked = asked.filter((_, i) => i !== drop);
  }
  return found
    .sort(rankBy(words))
    .filter((p) => p.title)
    .slice(0, 6)
    .map((p) => ({ title: p.title as string, url: p.fullurl as string, snippet: (p.extract ?? "").replace(/\s+/g, " ").trim().slice(0, 240) }));
}

// ---------------------------------------------------------------- news

/** What makes a question a news question; an encyclopedia is the wrong place for these. */
const NEWS_SHAPE = /\b(?:news|headlines?|breaking)\b|뉴스|속보|헤드라인/i;

/** "Sat, 28 Nov 2026 08:00:00 GMT" → how long ago that was, for a reader deciding what to open. */
function howLongAgo(rfc: string): string {
  const at = Date.parse(rfc);
  if (!Number.isFinite(at)) return "";
  const hours = Math.round((Date.now() - at) / 3_600_000);
  if (hours < 1) return "방금 전";
  if (hours < 24) return `${hours}시간 전`;
  if (hours < 48) return "어제";
  return new Date(at).toISOString().slice(0, 10);
}

/**
 * Google News' search feed: an ordinary RSS file with no key and no challenge (measured from an
 * address DuckDuckGo had blocked: 102 items for "AI news"). Each item is a headline with the
 * publisher and the time it ran, and a link that redirects through Google to the article.
 */
async function newsResults(query: string, lang: "ko" | "en", base: string): Promise<SearchHit[]> {
  // the edition decides language and country of the headlines
  const edition = lang === "ko" ? "hl=ko&gl=KR&ceid=KR:ko" : "hl=en-US&gl=US&ceid=US:en";
  const res = await fetch(`${base}?q=${encodeURIComponent(query)}&${edition}`, {
    headers: { "user-agent": WIKIPEDIA_UA, accept: "application/rss+xml, application/xml, text/xml" },
    signal: AbortSignal.timeout(8_000),
  });
  if (!res.ok) throw new Error(`news HTTP ${res.status}`);
  const xml = await res.text();
  const hits: SearchHit[] = [];
  const itemRe = /<item>([\s\S]*?)<\/item>/g;
  let item: RegExpExecArray | null;
  while ((item = itemRe.exec(xml)) && hits.length < 8) {
    const field = (tag: string): string => decodeEntities(new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`).exec(item![1])?.[1] ?? "");
    const url = field("link") || field("guid");
    const title = field("title");
    if (!title || !/^https?:\/\//.test(url)) continue;
    const from = [field("source"), howLongAgo(field("pubDate"))].filter(Boolean).join(" · ");
    hits.push({ title: title.slice(0, 160), url, snippet: from.slice(0, 240) });
  }
  return hits;
}

function safeResultUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  try {
    const u = new URL(raw);
    if ((u.protocol !== "http:" && u.protocol !== "https:") || u.username || u.password) return null;
    return u.href;
  } catch {
    return null;
  }
}

async function parseMcpResponse(res: Response): Promise<Record<string, unknown>> {
  const ct = res.headers.get("content-type") ?? "";
  const text = await res.text();
  if (ct.includes("text/event-stream")) {
    const messages = text
      .split(/\r?\n\r?\n/)
      .map((block) => block.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).join("\n"))
      .filter(Boolean);
    for (let i = messages.length - 1; i >= 0; i--) {
      try {
        return JSON.parse(messages[i]) as Record<string, unknown>;
      } catch { /* try prior event */ }
    }
    throw new Error("Parallel MCP returned an empty SSE stream");
  }
  return JSON.parse(text) as Record<string, unknown>;
}

/** Parse Parallel Search MCP `web_search` tool result into validated SearchHits plus any warnings. */
export function parseParallelResult(rawResult: unknown): { results: SearchHit[]; warnings: string[] } {
  const warnings: string[] = [];
  const env = rawResult as {
    isError?: boolean;
    structuredContent?: unknown;
    content?: { type?: string; text?: string }[];
  };
  if (env?.isError) throw new Error("Parallel search returned an error result");
  let data = env?.structuredContent;
  if (!data) {
    const text = env?.content?.find((c) => c.type === "text")?.text ?? "";
    data = JSON.parse(text);
  }
  const payload = data as { results?: unknown[]; errors?: unknown[]; warnings?: unknown[] | null };
  if (!Array.isArray(payload?.results)) throw new Error("Parallel search response missing results array");
  if (Array.isArray(payload.errors) && payload.errors.length > 0) {
    warnings.push(`Parallel reported ${payload.errors.length} extraction error(s)`);
  }
  if (Array.isArray(payload.warnings) && payload.warnings.length > 0) {
    warnings.push("Parallel reported partial coverage warnings");
  }
  const seen = new Set<string>();
  const hits: SearchHit[] = [];
  let skipped = 0;
  for (const item of payload.results) {
    const r = item as { url?: unknown; title?: unknown; excerpts?: unknown };
    const url = safeResultUrl(r?.url);
    const excerpts = Array.isArray(r?.excerpts) ? r.excerpts.filter((e): e is string => typeof e === "string" && e.trim().length > 0) : [];
    if (!url || excerpts.length === 0) {
      skipped++;
      continue;
    }
    if (seen.has(url)) continue;
    seen.add(url);
    hits.push({
      title: typeof r.title === "string" && r.title.trim() ? r.title.trim() : url,
      url,
      snippet: excerpts.join(" ").replace(/\s+/g, " ").trim().slice(0, 400),
    });
    if (hits.length >= 5) break;
  }
  if (skipped > 0) warnings.push(`skipped ${skipped} malformed or empty source(s)`);
  return { results: hits, warnings };
}

/** Streamable HTTP MCP client for Parallel Search (https://search.parallel.ai/mcp). Keyless light tier or PARALLEL_API_KEY. */
export async function parallelSearch(
  query: string,
  cfg: ParallelSearchConfig
): Promise<{ results: SearchHit[]; warnings: string[] }> {
  const baseHeaders: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "user-agent": "OpenBot/0.1.0",
  };
  if (cfg.apiKey) baseHeaders.authorization = `Bearer ${cfg.apiKey}`;

  const initRes = await fetch(cfg.url, {
    method: "POST",
    headers: baseHeaders,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "openbot", version: VERSION } },
    }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!initRes.ok) throw new Error(`Parallel MCP initialize HTTP ${initRes.status}`);
  const mcpSessionId = initRes.headers.get("mcp-session-id");
  await initRes.text().catch(() => undefined);

  const callHeaders = mcpSessionId ? { ...baseHeaders, "mcp-session-id": mcpSessionId } : baseHeaders;
  const callRes = await fetch(cfg.url, {
    method: "POST",
    headers: callHeaders,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "web_search",
        arguments: {
          objective: query,
          search_queries: [query],
          session_id: crypto.randomUUID(),
        },
      },
    }),
    signal: AbortSignal.timeout(25_000),
  });
  if (!callRes.ok) throw new Error(`Parallel MCP web_search HTTP ${callRes.status}`);
  const rpc = await parseMcpResponse(callRes);
  if (rpc.error) throw new Error(`Parallel MCP error: ${JSON.stringify(rpc.error)}`);
  return parseParallelResult(rpc.result);
}

export async function webSearch(query: string, bases: SearchBases = DEFAULT_BASES): Promise<SearchOutcome> {
  const parallelCfg: ParallelSearchConfig | undefined =
    bases.parallel ??
    (process.env.OPENBOT_SEARCH_PROVIDER === "parallel" || Boolean(process.env.PARALLEL_API_KEY)
      ? { url: process.env.OPENBOT_PARALLEL_MCP_URL || DEFAULT_PARALLEL_URL, apiKey: process.env.PARALLEL_API_KEY || undefined }
      : undefined);

  let parallelNote = "";
  if (parallelCfg) {
    try {
      const { results, warnings } = await parallelSearch(query, parallelCfg);
      if (results.length > 0) {
        return {
          query,
          source: "parallel",
          results,
          note: warnings.length > 0 ? warnings.join("; ") : undefined,
        };
      }
      parallelNote = "Parallel Search 결과가 없어 기본 검색으로 넘어갑니다. ";
    } catch (err) {
      parallelNote = `Parallel Search 실패(${err instanceof Error ? err.message : String(err)})로 기본 검색으로 넘어갑니다. `;
    }
  }

  // No answer at all is no result either. A connection to DuckDuckGo that fails outright used to
  // end the search with an error (measured against the real engine: curl timed out), so the sources
  // that do answer were never asked.
  let html = "";
  let blocked = false;
  let unreachable = false;
  try {
    ({ html, blocked } = await ddgHtml(query, bases.duckduckgo));
  } catch {
    unreachable = true;
  }
  const results = ddgResults(html);
  if (results.length) return { query, source: "duckduckgo", results, note: parallelNote ? parallelNote.trim() : undefined };

  let note: string;
  if (unreachable) {
    note = `${parallelNote}DuckDuckGo에 연결하지 못했습니다. 검색어를 바꿔 다시 호출해도 결과가 같으니 하지 마세요.`;
  } else if (blocked) {
    note = `${parallelNote}DuckDuckGo가 이 서버의 검색 요청을 일시적으로 차단했습니다(사람 확인 요구). 검색어를 바꿔 다시 호출해도 결과가 같으니 하지 마세요.`;
  } else {
    note = `${parallelNote}DuckDuckGo 검색 결과가 없습니다.`;
  }
  const refused = blocked || unreachable;
  const lang = langOf(query);
  if (NEWS_SHAPE.test(query)) {
    try {
      const news = await newsResults(query, lang, bases.news(lang));
      if (news.length) {
        return {
          query,
          source: "google-news",
          results: news,
          note: `${note} Google 뉴스 목록으로 대체합니다 — 제목·언론사·발행 시각이 실려 있습니다. 기사 본문은 browser.fetch로 여세요.`,
        };
      }
    } catch {
      // an encyclopedia is still worth asking
    }
  }
  try {
    const wiki = await wikipediaResults(query, bases.wikipedia);
    if (wiki.length) {
      return {
        query,
        source: "wikipedia",
        results: wiki,
        note: `${note} Wikipedia(백과사항) 결과로 대체합니다 — 최신 뉴스나 블로그 글은 포함되지 않습니다. 특정 글은 browser.fetch로 직접 여세요.`,
      };
    }
  } catch {
    // the engine is the only one left to report on
  }
  return refused
    ? { query, blocked: true, results: [], note: `${note} 잠시 후 다시 시도하거나, 주소를 알고 있다면 browser.fetch로 직접 여세요.` }
    : { query, results: [], note: `${note} browser.fetch로 직접 URL을 열어보세요.` };
}
