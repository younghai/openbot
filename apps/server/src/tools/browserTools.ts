import { registerTool, assertPublicHttpUrl } from "./gateway.js";

// ---------------------------------------------------------------- browser

registerTool({
  name: "browser.fetch",
  description: "Fetch a web page and return its readable text (scripts/styles stripped). Use for reading web content. http(s) only; private network addresses are blocked.",
  parameters: {
    type: "object",
    properties: { url: { type: "string", description: "full http(s) URL" } },
    required: ["url"],
  },
  async execute(_ctx, args) {
    const url = assertPublicHttpUrl(String(args.url ?? ""));
    const res = await fetch(url, {
      headers: { "user-agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 OpenBot/0.1", accept: "text/html,application/json,text/plain,*/*" },
      redirect: "follow",
      signal: AbortSignal.timeout(20_000),
    });
    const contentType = res.headers.get("content-type") ?? "";
    const raw = (await res.text()).slice(0, 2_000_000);
    if (contentType.includes("json")) {
      return { url: url.href, status: res.status, contentType, text: raw.slice(0, 12_000) };
    }
    const text = htmlToText(raw);
    const title = raw.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1]?.trim() ?? "";
    return { url: url.href, status: res.status, title, text: text.slice(0, 12_000) };
  },
});

function htmlToText(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(br|\/p|\/div|\/li|\/h[1-6]|\/tr)\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
