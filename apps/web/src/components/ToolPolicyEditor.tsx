import React, { useEffect, useState } from "react";
import { api, friendlyMessage } from "../api";
import type { PolicyPreset } from "../types";

type Mode = "allow" | "ask";
type Row = { tool: string; mode: string; explicit: number };

const MODE_LABEL: Record<Mode, string> = { allow: "자동 허용", ask: "승인 필요" };

/**
 * One line per tool: what the preset says, what is in force, and a choice. A choice made here is
 * the person's own decision for that tool — above every preset, a bot's own included — until it
 * is set back. The only way to reach a single tool's policy used to be the database.
 */
export function ToolPolicyEditor({ presets, current, overrides, onChanged }: {
  presets: PolicyPreset[];
  current: string;
  overrides: { tool: string; mode: string }[];
  onChanged: () => void;
}): JSX.Element | null {
  const [rows, setRows] = useState<Row[]>([]);
  const [filter, setFilter] = useState("");
  const [error, setError] = useState("");
  // a refused change leaves the select showing what was picked; a render puts the real value back
  const [, redraw] = useState(0);
  useEffect(() => { api.toolPolicies().then(setRows).catch(() => undefined); }, [overrides]);

  const active = presets.find((p) => p.id === current);
  const safe = presets.find((p) => p.id === "safe");
  const byTool = new Map(rows.map((r) => [r.tool, r]));
  const tools = [...new Set([...presets.flatMap((p) => Object.keys(p.changes)), ...rows.map((r) => r.tool)])].sort();
  const shown = tools.filter((t) => t.toLowerCase().includes(filter.trim().toLowerCase()));
  const overridden = new Set(overrides.map((o) => o.tool));

  const choose = async (tool: string, value: string): Promise<void> => {
    setError("");
    // the one change that takes a guard off: say what it means before it is made
    if (value === "allow" && safe?.changes[tool] === "ask"
      && !window.confirm(`"${tool}"을 자동 허용하겠습니까? 모든 봇이 이 도구를 묻지 않고 실행합니다. 봇별 정책보다도 우선합니다.`)) { redraw((n) => n + 1); return; }
    try {
      await api.setToolPolicy(tool, value === "preset" ? null : (value as Mode));
      onChanged();
    } catch (e) {
      setError(friendlyMessage(e instanceof Error ? e.message : String(e)));
    }
  };

  if (tools.length === 0) return null;
  return (
    <details className="tool-policy">
      <summary>도구별로 조정{overrides.length > 0 ? ` · ${overrides.length}개 조정됨` : ""}</summary>
      <p className="muted small">
        여기서 정한 값은 프리셋과 봇별 정책보다 우선합니다. "프리셋대로"로 되돌리거나 프리셋을 다시 적용하면 지워집니다.
      </p>
      <input placeholder="도구 찾기… (예: terminal)" value={filter} onChange={(e) => setFilter(e.target.value)} />
      <table className="table tool-policy-table">
        <thead>
          <tr><th>도구</th><th>프리셋</th><th>지금</th><th>결정</th></tr>
        </thead>
        <tbody>
          {shown.map((tool) => {
            const row = byTool.get(tool);
            const changed = overridden.has(tool);
            const presetMode = active?.changes[tool] as Mode | undefined;
            return (
              <tr key={tool} className={changed ? "overridden" : ""}>
                <td><code>{tool}</code></td>
                <td className="muted">{presetMode ? MODE_LABEL[presetMode] ?? presetMode : "—"}</td>
                <td>
                  {row ? MODE_LABEL[row.mode as Mode] ?? row.mode : "승인 필요"}
                  {changed && <span className="badge warn" style={{ marginLeft: 6 }}>조정됨</span>}
                </td>
                <td>
                  <select aria-label={`${tool} 결정`} value={changed ? row?.mode ?? "ask" : "preset"} onChange={(e) => void choose(tool, e.target.value)}>
                    <option value="preset">프리셋대로</option>
                    <option value="allow">자동 허용</option>
                    <option value="ask">승인 필요</option>
                  </select>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {shown.length === 0 && <p className="muted small">맞는 도구가 없습니다.</p>}
      {error && <p className="small" role="alert" style={{ color: "#f87171" }}>{error}</p>}
    </details>
  );
}
