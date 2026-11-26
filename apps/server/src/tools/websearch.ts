/**
 * Keyless web search behind `search.web`.
 *
 * DuckDuckGo's HTML endpoint needs no API key, but it answers a burst of requests from one
 * address with a human-check page ("Select all squares containing a duck", HTTP 202 — measured
 * while running this project's own test matrix). From then on every search came back empty, with
 * nothing to tell a blocked engine from a query with no hits, so a model kept rewording the query.
 *
 * A search that gets nothing from DuckDuckGo now falls back to Wikipedia's search API, which does
 * not challenge, and the result says which source answered. Wikipedia is an encyclopedia: good
 * for "what is X", no use for news.
 *
 * No DB import — the unit tests call these against a local HTTP server.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileP = promisify(execFile);

interface SearchHit {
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
  | { query: string; source: "duckduckgo" | "wikipedia"; results: SearchHit[]; note?: string }
  | { query: string; results: []; note: string; blocked?: true };

export interface SearchBases {
  duckduckgo: string;
  wikipedia(lang: string): string;
}

const DEFAULT_BASES: SearchBases = {
  duckduckgo: "https://html.duckduckgo.com/html/",
  wikipedia: (lang) => `https://${lang}.wikipedia.org/w/api.php`,
};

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

/** Wikipedia matches every word of a query, so a question sent as a sentence ("X 이 뭐야",
 *  "what is X") finds nothing — measured: "model context protocol" had 6 hits, the same words with
 *  "이 뭐야" had 0. Ask again with the shortest word removed. What is left over from a sentence is
 *  its filler, not its subject, and this runs only on the empty-answer path. */
const RELAX_STEPS = 4;

async function wikipediaResults(query: string, base: SearchBases["wikipedia"]): Promise<SearchHit[]> {
  const lang = /[가-힣]/.test(query) ? "ko" : "en";
  let words = query.split(/\s+/).filter(Boolean);
  for (let step = 0; ; step++) {
    const pages = await wikipediaPages(words.join(" "), lang, base);
    if (pages.length || words.length < 2 || step === RELAX_STEPS) {
      return pages
        .filter((p) => p.title && p.fullurl)
        .map((p) => ({ title: p.title as string, url: p.fullurl as string, snippet: (p.extract ?? "").replace(/\s+/g, " ").trim().slice(0, 240) }));
    }
    const shortest = words.reduce((min, w, i) => (w.length < words[min].length ? i : min), 0);
    words = words.filter((_, i) => i !== shortest);
  }
}

export async function webSearch(query: string, bases: SearchBases = DEFAULT_BASES): Promise<SearchOutcome> {
  const { html, blocked } = await ddgHtml(query, bases.duckduckgo);
  const results = ddgResults(html);
  if (results.length) return { query, source: "duckduckgo", results };

  let note: string;
  if (blocked) {
    note = "DuckDuckGo가 이 서버의 검색 요청을 일시적으로 차단했습니다(사람 확인 요구). 검색어를 바꿔 다시 호출해도 결과가 같으니 하지 마세요.";
  } else {
    note = "DuckDuckGo 검색 결과가 없습니다.";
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
  return blocked
    ? { query, blocked: true, results: [], note: `${note} 잠시 후 다시 시도하거나, 주소를 알고 있다면 browser.fetch로 직접 여세요.` }
    : { query, results: [], note: `${note} browser.fetch로 직접 URL을 열어보세요.` };
}
