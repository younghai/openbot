import React, { useState } from "react";
import { api } from "../api";
import type { Bootstrap } from "../types";
import { NeedsBot } from "./Welcome";

export function Routines({ boot, refresh, onMakeBot }: { boot: Bootstrap; refresh: () => void; onMakeBot?: () => void }): JSX.Element {
  const [botId, setBotId] = useState(boot.bots[0]?.id ?? "");
  const [name, setName] = useState("");
  const [cron, setCron] = useState("0 9 * * *");
  const [prompt, setPrompt] = useState("");
  const [mode, setMode] = useState<"act" | "report">("act");
  const [goal, setGoal] = useState("");
  // a routine written as "9시" fires at nine in the server's zone, which is not always the person's
  const schedule = <>cron 스케줄에 따라 봇이 스스로 대화를 시작합니다. 시간은 서버 시간대 <code>{boot.timezone}</code> 기준입니다. 실패 10회 연속 시 자동 비활성화됩니다.</>;

  // a routine is a bot's; with no bot there is nobody to give one to
  if (boot.bots.length === 0) {
    return (
      <div className="page">
        <h2>루틴</h2>
        <p className="muted">{schedule}</p>
        <NeedsBot reason="루틴은 스스로 대화를 시작할 봇이 있어야 만들 수 있습니다." onMakeBot={onMakeBot} />
      </div>
    );
  }
  return (
    <div className="page">
      <h2>루틴</h2>
      <p className="muted">{schedule}</p>

      <div className="card">
        <div className="form-grid">
          <label>봇</label>
          <select value={botId} onChange={(e) => setBotId(e.target.value)}>
            {boot.bots.map((b) => (
              <option key={b.id} value={b.id}>
                {b.emoji} {b.name}
              </option>
            ))}
          </select>
          <label>이름</label>
          <input value={name} onChange={(e) => setName(e.target.value)} placeholder="아침 브리핑" />
          <label>cron (분 시 일 월 요일)</label>
          <input value={cron} onChange={(e) => setCron(e.target.value)} placeholder="*/5 * * * * 또는 0 9 * * *" />
          <label>프롬프트</label>
          <textarea rows={3} value={prompt} onChange={(e) => setPrompt(e.target.value)} placeholder="오늘 할 일 정리해서 알려줘" />
          <label>실행 방식</label>
          <select value={mode} onChange={(e) => setMode(e.target.value as "act" | "report")}>
            <option value="act">실행 (도구 사용 가능)</option>
            <option value="report">보고만 (check-in — 읽기·요약만)</option>
          </select>
          <label>목표 (비우면 계속 반복)</label>
          <input value={goal} onChange={(e) => setGoal(e.target.value)} placeholder="예: 릴리스 노트 초안이 승인될 때까지 — 달성되면 자동 중지" />
        </div>
        <button
          className="btn primary"
          disabled={!botId || !cron.trim() || !prompt.trim()}
          onClick={async () => {
            await api.createRoutine({ botId, cron, prompt, name: name || cron, mode, goal: goal || undefined });
            setName("");
            setPrompt("");
            setGoal("");
            refresh();
          }}
        >
          루틴 추가
        </button>
      </div>

      {boot.routines.length === 0 && <p className="muted">루틴이 없습니다.</p>}
      {boot.routines.map((r) => {
        const bot = boot.bots.find((b) => b.id === r.bot_id);
        return (
          <div key={r.id} className="card row">
            <div>
              <strong>
                {bot?.emoji} {r.name}
              </strong>{" "}
              <code>{r.cron}</code>{" "}
              <span className={`badge ${r.enabled ? "ok" : "off"}`}>{r.enabled ? "켜짐" : "꺼짐"}</span>
              {r.failure_count > 0 && <span className="badge warn">실패 {r.failure_count}</span>}
              {r.mode === "report" && <span className="badge">보고만</span>}
              {r.goal && <span className="badge warn">🎯 목표</span>}
              <div className="muted small">
                {bot?.name} · 마지막 실행: {r.last_run_at ? new Date(r.last_run_at).toLocaleString("ko-KR") : "없음"}
              </div>
              <div className="small">{r.prompt}</div>
              {r.goal && <div className="muted small">🎯 {r.goal} — 봇이 달성 판정 시 자동 중지</div>}
            </div>
            <div className="row">
              <button className="btn" onClick={async () => { await api.patchRoutine(r.id, { enabled: !r.enabled }); refresh(); }}>
                {r.enabled ? "끄기" : "켜기"}
              </button>
              <button className="btn danger" onClick={async () => { await api.deleteRoutine(r.id); refresh(); }}>
                삭제
              </button>
            </div>
          </div>
        );
      })}
    </div>
  );
}
