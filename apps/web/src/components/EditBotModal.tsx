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
}: {
  boot: Bootstrap;
  bot: Bot;
  onClose: () => void;
  refresh: () => void;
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
  const defaultProvider = boot.providers.find((p) => p.is_default === 1);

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
