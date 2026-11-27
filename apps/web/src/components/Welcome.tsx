import React, { useEffect, useState } from "react";
import { api, friendlyMessage } from "../api";
import type { Bootstrap, BotTemplate } from "../types";

const PRESET_LABEL: Record<string, string> = { safe: "승인제", workshop: "터미널 자동 허용", locked: "잠금" };

/**
 * What a person sees on an instance that has no bot yet. It used to be the channel form — a page
 * about something they cannot use yet ("채널이 없습니다"), with no way to make the one thing
 * everything else starts from.
 */
export function Welcome({ boot, refresh, onOpenChat, onOpenSettings }: {
  boot: Bootstrap;
  refresh: () => void;
  onOpenChat: (conversationId: string) => void;
  onOpenSettings: () => void;
}): JSX.Element {
  const [templates, setTemplates] = useState<BotTemplate[]>([]);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");

  useEffect(() => { api.botTemplates().then(setTemplates).catch(() => setTemplates([])); }, []);

  const fromTemplate = async (template: BotTemplate): Promise<void> => {
    setBusy(template.id);
    setError("");
    try {
      const made = await api.createFromTemplate(template.id);
      refresh();
      onOpenChat(made.conversationId);
    } catch (e) {
      setError(friendlyMessage(e instanceof Error ? e.message : String(e)));
    } finally {
      setBusy("");
    }
  };

  const blank = async (): Promise<void> => {
    setBusy("blank");
    setError("");
    try {
      const made = await api.createBot({ name: name.trim() });
      refresh();
      onOpenChat(made.conversationId);
    } catch (e) {
      setError(friendlyMessage(e instanceof Error ? e.message : String(e)));
    } finally {
      setBusy("");
    }
  };

  const hasModel = boot.providers.some((p) => p.is_default === 1);
  return (
    <div className="page welcome">
      <h2>어떤 봇을 먼저 만들까요?</h2>
      <p className="muted" style={{ marginTop: 0 }}>
        봇 하나가 팀원 하나입니다. 템플릿에서 고르면 만들자마자 첫 작업을 시작합니다. 나중에 얼마든지 더 만들 수 있습니다.
      </p>

      <div className="welcome-grid">
        {templates.map((t) => (
          <button key={t.id} className="template-card welcome-card" disabled={busy !== ""} onClick={() => void fromTemplate(t)}>
            <span className="welcome-icon">{t.icon}</span>
            <strong>{t.title}</strong>
            <span className="muted small welcome-desc">{t.description}</span>
            <span className="row" style={{ justifyContent: "space-between", alignItems: "center", width: "100%", marginTop: 6 }}>
              <span className={`badge ${t.policyPreset === "workshop" ? "warn" : ""}`}>{PRESET_LABEL[t.policyPreset] ?? t.policyPreset}</span>
              <span className="btn small primary">{busy === t.id ? "만드는 중…" : "만들고 시작하기 →"}</span>
            </span>
          </button>
        ))}
      </div>

      <div className="card welcome-blank">
        <h3 style={{ marginTop: 0 }}>직접 만들기</h3>
        <p className="muted small" style={{ marginBottom: 10 }}>
          이름만 넣으면 빈 봇이 생깁니다. 성격과 모델은 만든 뒤 대화 화면의 ✏️ 버튼에서 정합니다.
        </p>
        <div className="row">
          <input placeholder="봇 이름 (예: 비서)" value={name} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter" && name.trim() && !busy) void blank(); }} />
          <button className="btn primary" disabled={!name.trim() || busy !== ""} onClick={() => void blank()}>만들기</button>
        </div>
      </div>

      <p className="muted small welcome-foot">
        {hasModel
          ? "모델은 이미 연결되어 있습니다. 모델을 바꾸려면 "
          : "아직 모델이 없습니다 — 이 상태에서는 봇이 흉내낸 답만 냅니다. 키 없이 쓸 수 있는 Ollama를 "}
        <button className="link-btn" onClick={onOpenSettings}>설정에서 모델 연결하기 →</button>
      </p>
      {error && <p className="test-result" role="alert">{error}</p>}
    </div>
  );
}

/**
 * For a page that needs a bot to be of any use, on an instance that has none. The channel form,
 * the task board and the routines page each showed their form with nothing to fill it with, and
 * no word about what to do first (first-run audit, empty instance).
 */
export function NeedsBot({ reason, onMakeBot }: { reason: string; onMakeBot?: () => void }): JSX.Element | null {
  if (!onMakeBot) return null;
  return (
    <div className="card next-step">
      <div>
        <strong>아직 봇이 없습니다.</strong>
        <div className="muted small">{reason} 봇을 만들면 여기서 바로 이어할 수 있습니다.</div>
      </div>
      <button className="btn primary" onClick={onMakeBot}>봇 만들기 →</button>
    </div>
  );
}
