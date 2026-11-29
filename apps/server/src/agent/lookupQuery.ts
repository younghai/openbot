/**
 * What to search for when the lookup has to be run for the model, taken from the person's own words.
 *
 * Asked to write "the query only", qwen2.5:14b answered with two sentences and a made-up source
 * address, and that went to the search engine as the query (measured). So the subject is read off
 * the request first, and what the model writes is used only when it is shaped like a query.
 *
 * No imports: unit-tested on its own.
 */

/** How a request talks around its subject: what is to be done with it, and where a sentence ends. */
const REQUEST_TAIL =
  /\s*(?:에\s*대해(?:서)?|관해|관하여|(?:이|가)\s*(?:무엇|뭐|어떻게|왜)|(?:을|를)\s*(?:검색|찾아|조사|알려|설명|요약)|웹에서|인터넷에서|구글에서|검색|조사해|찾아\s*(?:줘|봐|주세요)|알려\s*줘|설명해|요약해|\b(?:search(?:ed|ing)?|google|look(?:ed)?\s?up|find|browse|cite|tell\s?me|explain|summar(?:i)?ze)\b|[.?!।\n]|$)/i;

/** Question words an English request opens with; the subject follows them. */
const ENGLISH_LEAD = /^(?:what\s+(?:is|are|was|were)|who\s+(?:is|was)|where\s+(?:is|was)|when\s+(?:is|was)|why\s+(?:is|does)|how\s+(?:does|do|did)|which)\s+/i;

/** The subject of a request to look something up, as the person wrote it. "" when there is none. */
export function subjectOf(request: string): string {
  const text = request.trim();
  const quoted = /^[“"']([^”"']{2,120})[”"']/.exec(text) ?? /[“"]([^”"]{2,120})[”"]/.exec(text);
  if (quoted) return quoted[1].trim();
  // (an empty string split by a pattern that matches empty gives no pieces at all)
  const firstLine = text.split(/\n/)[0].replace(ENGLISH_LEAD, "").split(REQUEST_TAIL)[0] ?? "";
  // a particle on the end ("…개념을 검색") is the sentence's, not the subject's; so is a colon
  const bare = firstLine.trim().replace(/[.,:;!?]+$/, "").replace(/(?:으로|에서|은|는|이|가|을|를|의|에|로|도|만)$/, "").trim();
  return bare.length >= 2 ? bare.slice(0, 120) : "";
}

/** The model's words with the tool's own name taken off the front: asked for a query, it wrote
 *  "search.web Model Context Protocol" (measured), and that is what the engine was asked. */
export function cleanQuery(text: string): string {
  return text.trim().replace(/^(?:search\.web|browser\.fetch)\s+/i, "").trim();
}

/** Whether what the model wrote can go to a search engine as it is. */
export function looksLikeQuery(text: string): boolean {
  const t = text.trim();
  if (t.length < 2 || t.length > 120) return false;
  // a link or a bracketed one: that is an answer with its source in it
  if (/https?:\/\/|\[[^\]]*\]\(/.test(t)) return false;
  // a second sentence: that is prose
  if (/[.!?]\s+\S/.test(t)) return false;
  return t.split(/\s+/).filter(Boolean).length <= 12;
}
