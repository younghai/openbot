import React, { useEffect, useState } from "react";
import { api } from "../api";
import type { AuditRow, Bootstrap } from "../types";
import { NeedsBot } from "./Welcome";

const DECISION: Record<AuditRow["decision"], { label: string; className: string }> = {
  allow: { label: "허용", className: "ok" },
  deny: { label: "차단", className: "off" },
  error: { label: "오류", className: "warn" },
};
/** Who or what started the run (the server records it as audit_log.initiator). */
const INITIATOR: Record<string, string> = {
  person: "사용자 요청",
  routine: "루틴 (무인)",
  handoff: "봇 위임",
};

export function AuditLog({ boot, onMakeBot }: { boot: Bootstrap; onMakeBot?: () => void }): JSX.Element {
  const [rows, setRows] = useState<AuditRow[]>([]);
  // "what ran while nobody was watching": routines and bot-to-bot handoffs. The server has
  // answered this question since the initiator column was added; nothing on screen asked it.
  const [unattendedOnly, setUnattendedOnly] = useState(false);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = async (): Promise<void> => {
      try {
        setRows(await api.audit(200, unattendedOnly));
      } catch {
        /* keep what is on screen; the next pass retries */
      }
      // a hidden tab has nobody to show it to: poll it less often than the visible 5 seconds
      timer = setTimeout(() => void load(), document.hidden ? 20_000 : 5000);
    };
    void load();
    return () => { if (timer) clearTimeout(timer); };
  }, [unattendedOnly]);

  return (
    <div className="page">
      <h2>감사 로그</h2>
      <div className="row" style={{ justifyContent: "space-between", flexWrap: "wrap", gap: 10 }}>
        <p className="muted" style={{ margin: 0 }}>모든 도구 실행은 누가 시작했는지와 정책 판정(허용·차단·오류)과 함께 기록됩니다. 5초마다 자동 새로고침.</p>
        <label className="small row" style={{ gap: 6, cursor: "pointer" }}>
          <input type="checkbox" checked={unattendedOnly} onChange={(e) => setUnattendedOnly(e.target.checked)} />
          내가 없을 때 실행된 것만 (루틴·봇 위임)
        </label>
      </div>
      <table className="table">
        <thead>
          <tr>
            <th>시각</th>
            <th>봇</th>
            <th>누가 시작</th>
            <th>도구</th>
            <th>판정</th>
            <th>상세</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.id}>
              <td>{new Date(r.created_at).toLocaleTimeString("ko-KR")}</td>
              <td>{boot.bots.find((b) => b.id === r.bot_id)?.name ?? (r.bot_id ? "(삭제된 봇)" : "—")}</td>
              <td>
                <span className={`badge ${r.initiator && r.initiator !== "person" ? "warn" : ""}`}>{INITIATOR[r.initiator ?? "person"] ?? r.initiator}</span>
              </td>
              <td>
                <code>{r.tool}</code>
                <details>
                  <summary className="muted small">인자</summary>
                  <pre className="tool-body">{(() => { try { return JSON.stringify(JSON.parse(r.args ?? ""), null, 2); } catch { return r.args; } })()}</pre>
                </details>
              </td>
              <td>
                <span className={`badge ${DECISION[r.decision]?.className ?? ""}`}>{DECISION[r.decision]?.label ?? r.decision}</span>
              </td>
              <td className="muted small">{r.detail}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {rows.length === 0 && <p className="muted">{unattendedOnly ? "내가 없을 때 실행된 기록이 없습니다" : "아직 기록이 없습니다. 봇이 도구를 한 번 실행하면 누가 시작했는지, 허용·차단 여부와 함께 여기에 쌓입니다."}</p>}
      {rows.length === 0 && boot.bots.length === 0 && <NeedsBot reason="기록은 봇이 도구를 실행해야 쌓입니다." onMakeBot={onMakeBot} />}
    </div>
  );
}
