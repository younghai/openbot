import { describe, it, expect } from "vitest";
import { rankChatModels, type PresetModel } from "../src/presets.js";

// 회귀: bge-m3(임베딩 전용)이 알파벳 순으로 먼저 있어서 첫 실행의 기본 대화 모델로 선택되던 결함.
// capabilities는 이 머신의 Ollama /api/show 실측값이다.
describe("rankChatModels", () => {
  const installed: PresetModel[] = [
    { name: "bge-m3:latest", capabilities: ["embedding"] },
    { name: "qwen2.5:14b", capabilities: ["completion", "tools"] },
    { name: "qwen3.5:4b", capabilities: ["completion", "vision", "tools", "thinking"] },
  ];

  it("never offers an embedding-only model for chat", () => {
    const names = rankChatModels(installed).map((m) => m.name);
    expect(names).not.toContain("bge-m3:latest");
    expect(names).toEqual(["qwen2.5:14b", "qwen3.5:4b"]);
  });

  it("marks exactly one model as recommended", () => {
    const ranked = rankChatModels(installed);
    expect(ranked.filter((m) => m.recommended).map((m) => m.name)).toEqual(["qwen2.5:14b"]);
  });

  it("falls back to a plain chat model when none calls tools", () => {
    const ranked = rankChatModels([
      { name: "embed", capabilities: ["embedding"] },
      { name: "chat-only", capabilities: ["completion"] },
    ]);
    expect(ranked).toHaveLength(1);
    expect(ranked[0]).toMatchObject({ name: "chat-only", recommended: true });
  });

  it("keeps a model whose capabilities are unknown instead of hiding it", () => {
    const ranked = rankChatModels([{ name: "mystery" }]);
    expect(ranked[0]).toMatchObject({ name: "mystery", recommended: true });
  });

  it("does not mutate the input list", () => {
    const copy = JSON.parse(JSON.stringify(installed));
    rankChatModels(installed);
    expect(installed).toEqual(copy);
  });
});
