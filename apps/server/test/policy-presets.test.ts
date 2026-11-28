import { describe, it, expect } from "vitest";
import { POLICY_PRESETS, derivePolicyPreset, presetMismatches, type PolicyMode } from "../src/policy-presets.js";

// 회귀: 활성 프리셋을 "프리셋의 모든 도구 행이 있고 값이 같다"로 판정했다. 그래서 나중 버전이 추가한 도구의
// 행이 하나 없거나 기본값으로 보강되기만 해도 잠금 인스턴스가 "custom"이 됐고, custom은 봇별 프리셋보다
// 우선하지 못해서 작업장 봇이 승인 없이 terminal.exec를 실행했다(측정).
type Row = { tool: string; mode: PolicyMode };
const preset = (id: string) => POLICY_PRESETS.find((p) => p.id === id)!;
const rowsOf = (id: string): Row[] => Object.entries(preset(id).changes).map(([tool, mode]) => ({ tool, mode }));
const without = (rows: Row[], tool: string) => rows.filter((r) => r.tool !== tool);
const withValue = (rows: Row[], tool: string, mode: PolicyMode) => rows.map((r) => (r.tool === tool ? { tool, mode } : r));

describe("derivePolicyPreset", () => {
  it("names the preset the rows are", () => {
    for (const p of POLICY_PRESETS) expect(derivePolicyPreset(rowsOf(p.id))).toBe(p.id);
  });

  it("still reads a locked instance as locked while a tool has no row yet", () => {
    expect(derivePolicyPreset(without(rowsOf("locked"), "knowledge.list"))).toBe("locked");
  });

  it("ignores a tool that no preset lists", () => {
    expect(derivePolicyPreset([...rowsOf("locked"), { tool: "mcp.someServer.someTool", mode: "allow" }])).toBe("locked");
  });

  it("reads an empty table as the first preset — the one a fresh install seeds", () => {
    expect(derivePolicyPreset([])).toBe(POLICY_PRESETS[0].id);
  });

  it("says custom when a row contradicts every preset, and counts what is off", () => {
    // the drift an upgrade used to cause: the new tool seeded with the list's default, not the operator's choice
    const drifted = withValue(rowsOf("locked"), "knowledge.list", "allow");
    expect(derivePolicyPreset(drifted)).toBe("custom");
    expect(presetMismatches(drifted, preset("locked"))).toBe(1);
    expect(presetMismatches(drifted, preset("safe"))).toBeGreaterThan(1);
    expect(presetMismatches(rowsOf("locked"), preset("locked"))).toBe(0);
  });

  it("leaves a tool the person set by hand out of the comparison", () => {
    // one tool loosened on a locked instance is still a locked instance
    const lockedWithOneChanged = rowsOf("locked").map((r) => (r.tool === "knowledge.list" ? { ...r, mode: "allow" as PolicyMode, explicit: 1 } : r));
    expect(derivePolicyPreset(lockedWithOneChanged)).toBe("locked");
    expect(presetMismatches(lockedWithOneChanged, preset("locked"))).toBe(0);
    // the same row without the mark is what "custom" is for
    const byHand = rowsOf("locked").map((r) => (r.tool === "knowledge.list" ? { ...r, mode: "allow" as PolicyMode } : r));
    expect(derivePolicyPreset(byHand)).toBe("custom");
    // a changed row also does not stand in for a missing one
    expect(derivePolicyPreset(without(lockedWithOneChanged, "search.web"))).toBe("locked");
  });

  it("keeps 잠금 the strictest preset tool for tool", () => {
    // policyFor lets a bot's own preset override the global row unless the global one is locked,
    // so locked may never be more permissive than safe or workshop
    for (const other of ["safe", "workshop"]) {
      for (const [tool, mode] of Object.entries(preset(other).changes)) {
        if (preset("locked").changes[tool] === "allow") expect(mode).toBe("allow");
      }
    }
  });
});
