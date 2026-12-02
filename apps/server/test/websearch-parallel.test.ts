import http from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseParallelResult, webSearch } from "../src/tools/websearch.js";

let server: http.Server;
let baseUrl = "";
let mode: "json" | "sse" | "error" = "json";
let lastAuth = "";

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/mcp") {
        lastAuth = req.headers.authorization ?? "";
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as { id: number; method: string };
        if (body.method === "initialize") {
          res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "sess-1" });
          res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-03-26" } }));
          return;
        }
        if (mode === "error") {
          res.writeHead(500, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "upstream down" }));
          return;
        }
        const rpc = {
          jsonrpc: "2.0",
          id: body.id,
          result: {
            structuredContent: {
              results: [
                { url: "https://docs.example.com/guide", title: "Guide", excerpts: ["Official setup instructions."] },
                { url: "https://docs.example.com/guide", title: "Duplicate", excerpts: ["Duplicate entry."] },
                { url: "https://user:pass@bad.example.com/", title: "Bad", excerpts: ["Credentialed URL"] },
                { url: "javascript:alert(1)", title: "XSS", excerpts: ["Bad scheme"] },
                { url: "https://empty.example.com/", title: "Empty", excerpts: ["   "] },
              ],
            },
          },
        };
        if (mode === "sse") {
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.end(`event: message\ndata: ${JSON.stringify(rpc)}\n\n`);
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(rpc));
        return;
      }
      if (url.pathname === "/ddg") {
        res.writeHead(200, { "content-type": "text/html" });
        res.end('<a class="result__a" href="https://fallback.example.com">Fallback Hit</a><div class="result__snippet">From DDG</div>');
        return;
      }
      res.writeHead(404).end();
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const addr = server.address() as { port: number };
  baseUrl = `http://127.0.0.1:${addr.port}`;
});

afterAll(() => {
  server.close();
});

describe("Parallel Search MCP provider", () => {
  it("parses JSON and SSE MCP responses, validates URLs, deduplicates, and sends Bearer key", async () => {
    mode = "json";
    const r1 = await webSearch("openbot guide", {
      duckduckgo: `${baseUrl}/ddg`,
      wikipedia: () => `${baseUrl}/wiki`,
      news: () => `${baseUrl}/news`,
      parallel: { url: `${baseUrl}/mcp`, apiKey: "par-test-key" },
    });
    expect(lastAuth).toBe("Bearer par-test-key");
    expect("source" in r1 && r1.source).toBe("parallel");
    expect(r1.results).toEqual([
      { title: "Guide", url: "https://docs.example.com/guide", snippet: "Official setup instructions." },
    ]);
    expect(r1.note).toMatch(/skipped 3/);

    mode = "sse";
    const r2 = await webSearch("openbot sse", {
      duckduckgo: `${baseUrl}/ddg`,
      wikipedia: () => `${baseUrl}/wiki`,
      news: () => `${baseUrl}/news`,
      parallel: { url: `${baseUrl}/mcp` },
    });
    expect("source" in r2 && r2.source).toBe("parallel");
    expect(r2.results).toHaveLength(1);
  });

  it("falls back to DuckDuckGo when Parallel fails", async () => {
    mode = "error";
    const r = await webSearch("fallback test", {
      duckduckgo: `${baseUrl}/ddg`,
      wikipedia: () => `${baseUrl}/wiki`,
      news: () => `${baseUrl}/news`,
      parallel: { url: `${baseUrl}/mcp` },
    });
    expect("source" in r && r.source).toBe("duckduckgo");
    expect(r.results[0]?.url).toBe("https://fallback.example.com");
    expect(r.note).toMatch(/Parallel Search 실패/);
  });

  it("rejects Parallel error envelopes cleanly", () => {
    expect(() => parseParallelResult({ isError: true })).toThrow(/error result/i);
  });
});
