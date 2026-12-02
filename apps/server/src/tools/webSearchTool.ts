import { registerTool } from "./gateway.js";
import { webSearch } from "./websearch.js";
import { credentialFor } from "../voice.js";

// ---------------------------------------------------------------- web search (keyless / optional Parallel MCP)

// The search itself lives in websearch.ts (no DB import, so its fallback is unit-tested).

registerTool({
  name: "search.web",
  description: "Search the web (DuckDuckGo keyless, or Parallel Search MCP when OPENBOT_SEARCH_PROVIDER=parallel or PARALLEL_API_KEY is configured). Use for current information, docs, or anything you don't know. Returns top results with title/url/snippet and the source that answered.",
  parameters: {
    type: "object",
    properties: {
      query: { type: "string", description: "search query" },
    },
    required: ["query"],
  },
  async execute(_ctx, args) {
    const query = String(args.query ?? "").trim();
    if (!query) throw new Error("query must not be empty");
    const vaultKey = credentialFor("PARALLEL_API_KEY");
    const wantParallel = process.env.OPENBOT_SEARCH_PROVIDER === "parallel" || Boolean(vaultKey || process.env.PARALLEL_API_KEY);
    if (wantParallel) {
      return webSearch(query, {
        duckduckgo: "https://html.duckduckgo.com/html/",
        wikipedia: (lang) => `https://${lang}.wikipedia.org/w/api.php`,
        news: () => "https://news.google.com/rss/search",
        parallel: {
          url: process.env.OPENBOT_PARALLEL_MCP_URL || "https://search.parallel.ai/mcp",
          apiKey: vaultKey || process.env.PARALLEL_API_KEY || undefined,
        },
      });
    }
    return webSearch(query);
  },
});
