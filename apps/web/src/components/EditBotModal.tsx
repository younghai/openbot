import React, { useEffect, useState } from "react";
import { api } from "../api";
import type { Bot, Bootstrap, PolicyPreset } from "../types";

/** A bot's own tool policy. null = follow the instance-wide policy (승인 Inbox). */
export function policyLabel(presetId: string | null | undefined, presets: PolicyPreset[]): string | null {
  if (!presetId) return null;
  return presets.find((p) => p.id === presetId)?.name ?? presetId;
}

export function EditBotModal({
  boot,
  bot,
  onClose,
  refresh,
  onOpenChat,
}: {
  boot: Bootstrap;
  bot: Bot;
  onClose: () => void;
  refresh: () => void;
  /** where the copy of this bot opens its conversation */
  onOpenChat?: (conversationId: string) => void;
}): JSX.Element {
  const [name, setName] = useState(bot.name);
  const [emoji, setEmoji] = useState(bot.emoji);
  const [persona, setPersona] = useState(bot.persona);
  const [providerId, setProviderId] = useState(bot.provider_id ?? "");
  const [computerId, setComputerId] = useState(bot.computer_id ?? "");
  const [tts, setTts] = useState<string>(bot.tts_provider);
  const [busy, setBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [policy, setPolicy] = useState<string>(bot.policy_preset ?? "");
  const [presets, setPresets] = useState<PolicyPreset[]>([]);
  useEffect(() => { api.policyPresets().then((r) => setPresets(r.presets)).catch(() => setPresets([])); }, []);
  // The monthly allowance. Only the monthly cap is enforced on the server, so only it is offered;
  // what was used is shown beside it, or the cap is a number with nothing to compare it to.
  const [capEnabled, setCapEnabled] = useState(false);
  const [capTokens, setCapTokens] = useState("");
  const [capUsed, setCapUsed] = useState<number | null>(null);
  // sent back unchanged: this form does not offer the daily cap, and must not empty it either
  const [capDaily, setCapDaily] = useState<number | null>(null);
  const [capError, setCapError] = useState("");
  useEffect(() => {
    api.usageCaps().then((rows) => {
      const mine = rows.find((r) => r.bot_id === bot.id);
      setCapEnabled(mine?.enabled === 1 && Boolean(mine.monthly_token_cap));
      setCapTokens(mine?.monthly_token_cap ? String(mine.monthly_token_cap) : "");
      setCapUsed(mine?.used_30d ?? null);
      setCapDaily(mine?.daily_token_cap ?? null);
    }).catch(() => undefined);
  }, [bot.id]);
  const defaultProvider = boot.providers.find((p) => p.is_default === 1);

  const saveCap = async (): Promise<boolean> => {
    setCapError("");
    const tokens = capEnabled ? Number(capTokens) : null;
    if (tokens !== null && (!Number.isInteger(tokens) || tokens <= 0)) {
      setCapError("상한은 1 이상의 정수(토큰 수)이어야 합니다.");
      return false;
    }
    await api.putUsageCap(bot.id, { monthlyTokenCap: tokens, dailyTokenCap: capDaily, enabled: capEnabled });
    return true;
  };
  // one switch for the two list settings: the request, then the list reads the new value
  const toggle = async (call: (value: boolean) => Promise<unknown>, value: boolean): Promise<void> => {
    setBusy(true);
    try {
      await call(value);
      refresh();
    } finally {
      setBusy(false);
    }
  };
  const duplicate = async (): Promise<void> => {
    setBusy(true);
    try {
      const copy = await api.duplicateBot(bot.id);
      refresh();
      onClose();
      onOpenChat?.(copy.conversationId);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <h3>봇 편집 — {bot.name}</h3>
        <div className="form-grid">
          <label>이름</label>
          <input value={name} onChange={(e) => setName(e.target.value)} />
          <label>이모지</label>
          <input value={emoji} onChange={(e) => setEmoji(e.target.value)} className="emoji-input" />
          <label>페르소나</label>
          <textarea rows={4} value={persona} onChange={(e) => setPersona(e.target.value)} />
          <label>모델</label>
          <select value={providerId} onChange={(e) => setProviderId(e.target.value)}>
            {/* "no provider" means "use the default", which is only mock when none is set */}
            <option value="">{defaultProvider ? `기본 모델 (${defaultProvider.name}) ★` : "없음 (mock)"}</option>
            {boot.providers.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name} ({p.model}){p.is_default ? " ★" : ""}
              </option>
            ))}
          </select>
          <label>컴퓨터</label>
          <select value={computerId} onChange={(e) => setComputerId(e.target.value)}>
            <option value="">기본 (Team Computer)</option>
            {boot.computers.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name} ({c.kind})
              </option>
            ))}
          </select>
          <label>음성</label>
          <select value={tts} onChange={(e) => setTts(e.target.value)}>
            <option value="browser">브라우저 (키 불필요)</option>
            <option value="elevenlabs">ElevenLabs</option>
            <option value="openai">OpenAI</option>
            <option value="cartesia">Cartesia</option>
            <option value="fish">Fish Audio</option>
          </select>
          <label>도구 정책</label>
          <select value={policy} onChange={(e) => setPolicy(e.target.value)}>
            <option value="">전체 설정 따름 (승인 Inbox에서 지정)</option>
            {presets.map((p) => (
              <option key={p.id} value={p.id}>{p.name} — {p.description.split(".")[0]}</option>
            ))}
          </select>
          <label>이번 달 토큰 상한</label>
          <div>
            <div className="row" style={{ flexWrap: "wrap", gap: 8 }}>
              <label className="row small" style={{ gap: 6 }}>
                <input type="checkbox" checked={capEnabled} onChange={(e) => setCapEnabled(e.target.checked)} />
                이 봇이 쓰는 토큰을 제한
              </label>
              <input type="number" min={1} step={1000} placeholder="예: 500000" value={capTokens} disabled={!capEnabled} onChange={(e) => setCapTokens(e.target.value)} style={{ width: 140 }} />
              <span className="muted small">토큰{capUsed !== null ? ` · 지난 30일 사용 ${capUsed.toLocaleString()}` : ""}</span>
            </div>
            <div className="muted small">상한을 넘기면 다음 달까지 이 봇은 답하지 않고, 대화에 그 사실을 알립니다.</div>
            {capError && <div className="small" role="alert" style={{ color: "#f87171" }}>{capError}</div>}
          </div>
        </div>
        <div className="row" style={{ flexWrap: "wrap", gap: 8, marginTop: 12 }}>
          <button className="btn" disabled={busy} onClick={() => void duplicate()}>복제하기</button>
          <button className="btn" disabled={busy} onClick={() => void toggle((v) => api.pinBot(bot.id, v), bot.pinned !== 1)}>
            {bot.pinned === 1 ? "📌 고정 해제" : "📌 목록 위에 고정"}
          </button>
          <button className="btn" disabled={busy} onClick={() => void toggle((v) => api.hideBot(bot.id, v), bot.hidden !== 1)}>
            {bot.hidden === 1 ? "목록에 다시 표시" : "목록에서 숨기기"}
          </button>
          <span className="muted small" style={{ alignSelf: "center" }}>숨겨도 봇은 계속 일합니다(루틴·채널). 봇 목록의 "숨긴 봇"에서 되돌릴 수 있습니다.</span>
        </div>
        <div className="row" style={{ justifyContent: "space-between", marginTop: 14 }}>
          <div className="row">
            {!confirmDelete ? (
              <button className="btn danger" onClick={() => setConfirmDelete(true)}>
                봇 삭제…
              </button>
            ) : (
              <button
                className="btn danger"
                disabled={busy}
                onClick={async () => {
                  setBusy(true);
                  try {
                    await api.deleteBot(bot.id);
                    refresh();
                    onClose();
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                정말 삭제 — 대화·메모리·루틴·브라우저 로그인 정보가 지워집니다 (워크스페이스·지식 파일은 남음)
              </button>
            )}
          </div>
          <div className="row">
            <button className="btn" onClick={onClose}>
              취소
            </button>
            <button
              className="btn primary"
              disabled={!name.trim() || busy}
              onClick={async () => {
                setBusy(true);
                try {
                  if (!(await saveCap())) return;
                  await api.patchBot(bot.id, {
                    name,
                    emoji,
                    persona,
                    providerId: providerId || null,
                    computerId: computerId || null,
                    ttsProvider: tts,
                    policyPreset: policy || null,
                  });
                  refresh();
                  onClose();
                } finally {
                  setBusy(false);
                }
              }}
            >
              저장
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
