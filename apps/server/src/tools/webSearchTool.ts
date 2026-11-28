import { registerTool } from "./gateway.js";
import { webSearch } from "./websearch.js";

// ---------------------------------------------------------------- web search (keyless)

// The search itself lives in websearch.ts (no DB import, so its fallback is unit-tested).

registerTool({
  name: "search.web",
  description: "Search the web (DuckDuckGo, no API key). Use for current information, docs, or anything you don't know. Returns top results with title/url/snippet and the source that answered.",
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
    return webSearch(query);
  },
});
