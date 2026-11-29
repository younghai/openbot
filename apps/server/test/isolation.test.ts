import { describe, it, expect } from "vitest";
import os from "node:os";
import path from "node:path";
import { DATA_DIR } from "../src/config.js";

// 회귀: 유닛 테스트 하나(knowledge.test.ts)가 가져오는 순간 DB를 여는 모듈을 불러오는데, 데이터 디렉터리를
// 정하는 곳이 없었다. 그래서 `pnpm test:unit`을 돌릴 때마다 저장소의 data/ — 사람의 DB — 가 열리고 그날의
// 스키마 문장이 거기서 실행됐다(실측: 나중에 지운 칼럼이 그 DB에 남아 있다).
describe("unit tests and the person's data", () => {
  it("run in a directory of their own, never in the repository's data/", () => {
    expect(DATA_DIR.startsWith(os.tmpdir())).toBe(true);
    expect(path.resolve(DATA_DIR)).not.toBe(path.resolve(process.cwd(), "../../data"));
  });

  it("name that directory to every other test, whichever of them loads first", () => {
    expect(process.env.OPENBOT_DATA_DIR).toBeTruthy();
    expect(path.resolve(process.env.OPENBOT_DATA_DIR as string)).toBe(path.resolve(DATA_DIR));
  });
});
