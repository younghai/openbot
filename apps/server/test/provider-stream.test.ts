import { describe, it, expect, beforeAll, afterAll } from "vitest";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";

// 회귀: OpenAI 호환 서버는 stream_options.include_usage를 보내야만 스트림 끝에 사용량을 실어 보낸다.
// 보내지 않아서 로컬 모델의 호출이 전부 usage {}로 기록되었고, 월간 사용량과 상한은 0인 채로 있었다
// (Ollama 0.33.3 실측: 없음 → 마지막 청크에 usage 없음, 있음 → prompt 11 / completion 5).
describe("the OpenAI-compatible stream", () => {
  let server: http.Server;
  let base: string;
  let seenBody: Record<string, unknown> | undefined;
  // a server that has never heard of tool_choice answers 400 to it
  let rejectsToolChoice = false;
  const chunk = (delta: Record<string, unknown>, finish: string | null): string =>
    `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      let raw = "";
      req.on("data", (c: Buffer) => { raw += c.toString(); });
      req.on("end", () => {
        seenBody = JSON.parse(raw) as Record<string, unknown>;
        if (rejectsToolChoice && seenBody.tool_choice !== undefined) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { message: "unknown field: tool_choice" } }));
          return;
        }
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(chunk({ content: "pong" }, null));
        res.write(chunk({}, "stop"));
        // what OpenAI-compatible servers add when asked: a last chunk with no choice, only the cost
        res.write(`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 1, model: "m", choices: [], usage: { prompt_tokens: 11, completion_tokens: 5, total_tokens: 16 } })}\n\n`);
        res.write("data: [DONE]\n\n");
        res.end();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  });
  afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

  it("asks for the cost of the call and reads it from the last chunk", async () => {
    process.env.OPENBOT_SECRET = "unit-test-secret";
    process.env.OPENBOT_DATA_DIR = path.join(os.tmpdir(), "openbot-unit-provider");
    const { providerForRow } = await import("../src/agent/providers.js");
    const provider = providerForRow({ id: "p", name: "local", kind: "openai-compatible", base_url: base, api_key_enc: null, model: "m", is_default: 1, created_at: 0 });
    const streamed: string[] = [];
    const res = await provider.chat({ messages: [{ role: "user", content: "ping" }], tools: [], onDelta: (t) => streamed.push(t) });

    expect(seenBody?.stream).toBe(true);
    expect(seenBody?.stream_options).toEqual({ include_usage: true });
    expect(seenBody?.tools).toBeUndefined();
    expect(res.message.content).toBe("pong");
    expect(streamed.join("")).toBe("pong");
    expect(res.usage).toEqual({ inputTokens: 11, outputTokens: 5 });
  });

  // 회귀: 검색을 부탁받은 로컬 모델이 되물려도 도구를 부르지 않았다. 도구 하나만 놓고 호출을 강제하니
  // 불렀다(Ollama 실측 2/2, 강제 없이 0/5).
  it("forces a tool call when asked to, and asks again without it where that is not understood", async () => {
    process.env.OPENBOT_SECRET = "unit-test-secret";
    process.env.OPENBOT_DATA_DIR = path.join(os.tmpdir(), "openbot-unit-provider");
    const { providerForRow } = await import("../src/agent/providers.js");
    const provider = providerForRow({ id: "p", name: "local", kind: "openai-compatible", base_url: base, api_key_enc: null, model: "m", is_default: 1, created_at: 0 });
    const search = { name: "search.web", description: "Search the web", parameters: { type: "object", properties: { query: { type: "string" } }, required: ["query"] } };

    await provider.chat({ messages: [{ role: "user", content: "look this up" }], tools: [search], toolChoice: "required" });
    expect(seenBody?.tool_choice).toBe("required");
    expect(seenBody?.tools).toHaveLength(1);

    rejectsToolChoice = true;
    const res = await provider.chat({ messages: [{ role: "user", content: "look this up" }], tools: [search], toolChoice: "required" });
    expect(res.message.content).toBe("pong"); // the second request went through
    expect(seenBody?.tool_choice).toBeUndefined();
    expect(seenBody?.tools).toHaveLength(1);
  });
});
