import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { DATA_DIR } from "../src/config.js";
import { chunkDocument, indexFile, KNOWLEDGE_DIR } from "../src/knowledge.js";

describe("chunkDocument", () => {
  it("returns empty for short text", () => {
    expect(chunkDocument("")).toEqual([]);
    expect(chunkDocument("short")).toEqual([]);
  });

  it("chunks a short doc exactly once (no overlap loop)", () => {
    // 회귀: 178자 문서가 겹침 재진입으로 501청크까지 반복 생성되던 버그
    const doc = "우리 할머니의 김치찌개 레시피. 재료: 묵은지 한포기, 돼지고기, 고춧가루. 오래 끓일수록 국물이 진해진다.";
    expect(chunkDocument(doc)).toHaveLength(1);
  });

  it("chunks text larger than CHUNK_SIZE", () => {
    const long = "a".repeat(2000);
    const chunks = chunkDocument(long);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks[0].length).toBeLessThanOrEqual(800);
  });

  it("caps chunk count", () => {
    const huge = "x".repeat(800 * 600);
    const chunks = chunkDocument(huge);
    expect(chunks.length).toBeLessThanOrEqual(501); // cap is `> 500` so max is 501
  });

  it("preserves most content across chunks", () => {
    const text = "Hello world. ".repeat(100);
    const chunks = chunkDocument(text);
    const total = chunks.reduce((sum, c) => sum + c.length, 0);
    expect(total).toBeGreaterThan(text.length * 0.5);
  });
});

describe("indexFile", () => {
  it("indexes nothing under an id that names some other directory", () => {
    // the route takes the id from the request: ".." with ".secret" named the data directory
    fs.writeFileSync(path.join(DATA_DIR, ".secret"), "vault-key-sentinel-7f31\n");
    fs.mkdirSync(path.join(KNOWLEDGE_DIR, "bot-index"), { recursive: true });
    fs.writeFileSync(path.join(KNOWLEDGE_DIR, "bot-index", "notes.md"), "index-me-sentinel-7f31 " + "text ".repeat(200));
    try {
      expect(indexFile("bot-index", "notes.md")).toBeGreaterThan(0);
      expect(indexFile("..", ".secret")).toBe(0);
      expect(indexFile("../..", ".secret")).toBe(0);
      expect(indexFile("bot-index", "../../.secret")).toBe(0);
    } finally {
      fs.rmSync(path.join(KNOWLEDGE_DIR, "bot-index"), { recursive: true, force: true });
    }
  });
});
