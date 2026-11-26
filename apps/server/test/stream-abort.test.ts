import { describe, it, expect } from "vitest";
import { streamOut } from "../src/agent/providers.js";

// 회귀: 취소 검사가 루프 반복의 시작에만 있어서, 답변을 스트리밍하는 동안 "중지"는
// 모델 호출이 끝날 때까지 아무 효과가 없었다. 신호가 꺼지면 그 자리에서 멈춰야 한다.
describe("streamOut", () => {
  it("emits the text in order, split on whitespace", async () => {
    const got: string[] = [];
    await streamOut("a b c", (t) => got.push(t));
    expect(got.join("")).toBe("a b c");
  });

  it("emits nothing when the signal is already aborted", async () => {
    const ac = new AbortController();
    ac.abort();
    const got: string[] = [];
    await expect(streamOut("a b c d", (t) => got.push(t), ac.signal)).rejects.toThrow();
    expect(got).toEqual([]);
  });

  it("stops mid-stream when aborted after the first word", async () => {
    const ac = new AbortController();
    const got: string[] = [];
    const run = streamOut("one two three four five six", (t) => { got.push(t); if (got.length === 1) ac.abort(); }, ac.signal);
    await expect(run).rejects.toThrow();
    expect(got.join("")).toBe("one");
  });

  it("finishes the whole text when the signal is never aborted", async () => {
    const ac = new AbortController();
    const got: string[] = [];
    await streamOut("x y z", (t) => got.push(t), ac.signal);
    expect(got.join("")).toBe("x y z");
  });
});
