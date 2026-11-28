/**
 * Should a request that a browser says came from `origin` be answered at all?
 *
 * Browsers keep a page from reading another site's responses, but nothing stops it from sending:
 * a JSON body labelled text/plain needs no preflight, and a WebSocket has no same-origin rule.
 * So on an instance without an access token — the default on localhost — any page the person had
 * open could create bots over REST, and over the socket read every event (conversation ids
 * included) and send chat messages (measured before this check: POST /api/bots → 201 and the bot
 * existed; a WebSocket with a foreign Origin opened and received `hello`).
 *
 * The browser's own word is the rule: `Sec-Fetch-Site` says whether the request leaves its
 * page's origin, a page cannot set it, and a reverse proxy passes it on. It is what keeps the
 * server's own page working behind a proxy that rewrites the Host header — comparing Origin with
 * Host alone broke `pnpm dev` (the Vite proxy rewrites Host; measured: POST /api/bots → 403).
 * "same-site" is refused as well: for localhost that is merely another port on the same machine.
 *
 * Where the header is missing (older Safari, a script that sends an Origin), fall back to the
 * Host, and to OPENBOT_ALLOWED_ORIGINS (comma-separated) for a second UI hosted elsewhere.
 *
 * No imports: the rule is tested on its own, and both the HTTP middleware and the socket upgrade
 * call it.
 */
export interface OriginFacts {
  origin?: string;
  host?: string;
  /** the Sec-Fetch-Site request header */
  fetchSite?: string;
}

export function originAllowed({ origin, host, fetchSite }: OriginFacts, allowList: string = process.env.OPENBOT_ALLOWED_ORIGINS ?? ""): boolean {
  // curl, scripts, the desktop shell's own requests: a browser always sends an Origin
  if (!origin) return true;
  const normalise = (value: string): string => value.trim().replace(/\/+$/, "").toLowerCase();
  if (allowList.split(",").map(normalise).filter(Boolean).includes(normalise(origin))) return true;
  if (fetchSite === "same-origin" || fetchSite === "none") return true;
  if (fetchSite) return false;
  // "null" is what a browser sends for an opaque origin (a sandboxed frame, a file:// page)
  if (normalise(origin) === "null") return false;
  try {
    // host and port; not the scheme, because behind a proxy that terminates TLS the page's origin
    // is https and the server cannot know
    return new URL(origin).host === (host ?? "").trim().toLowerCase();
  } catch {
    return false;
  }
}
