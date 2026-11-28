import React, { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { api, friendlyMessage } from "../api";
import type { Bootstrap, Conversation } from "../types";

type Mode = "all" | "lead" | "auto";

const MODES: { value: Mode; label: string; hint: string }[] = [
  { value: "all", label: "모든 봇이 순서대로", hint: "메시지를 보내면 멤버 봇이 가입한 순서대로 하나씩 답합니다." },
  { value: "lead", label: "첫 번째 봇만", hint: "멤버 목록의 첫 봇만 답합니다. 나머지 봇은 보기만 합니다." },
  { value: "auto", label: "모델이 담당 봇을 고름", hint: "기본 모델이 메시지를 읽고 답할 봇을 하나 고릅니다. 모델이 없으면 첫 봇이 답합니다." },
];

/**
 * "⋯" beside a conversation's title: what can be done to the conversation itself. A channel has a
 * name, a way of deciding who answers, and can be removed; a direct conversation can be emptied.
 * None of it could be done from the screen — a channel kept the name it was created with until
 * its bot was deleted.
 */
export function ConversationActions({ conversation, boot, refresh, onCleared }: {
  conversation: Conversation;
  boot: Bootstrap;
  refresh: () => void;
  /** a direct conversation was emptied: its messages have to be read again */
  onCleared: () => void;
}): JSX.Element {
  const [open, setOpen] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [settings, setSettings] = useState(false);
  const [error, setError] = useState("");
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent): void => {
      if (root.current?.contains(e.target as Node)) return;
      setOpen(false);
      setConfirming(false);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [open]);
  const isChannel = conversation.kind === "channel";

  const remove = async (): Promise<void> => {
    setError("");
    try {
      await api.deleteConversation(conversation.id);
      setOpen(false);
      if (isChannel) refresh();
      else onCleared();
    } catch (e) {
      setError(friendlyMessage(e instanceof Error ? e.message : String(e)));
    }
  };

  return (
    <div className="conv-actions" ref={root}>
      <button className="icon-btn" title={isChannel ? "채널 메뉴" : "대화 메뉴"} aria-haspopup="menu" aria-expanded={open}
        onClick={() => { setOpen((v) => !v); setConfirming(false); setError(""); }}>⋯</button>
      {open && (
        <div className="conv-menu" role="menu">
          {isChannel && (
            <button role="menuitem" onClick={() => { setOpen(false); setSettings(true); }}>
              채널 설정…
              <span className="muted small">이름 · 누가 답할지 · 안내문 · 멤버</span>
            </button>
          )}
          {!confirming ? (
            <button role="menuitem" className="danger" onClick={() => setConfirming(true)}>
              {isChannel ? "채널 삭제…" : "이 대화의 기록 지우기…"}
            </button>
          ) : (
            <div className="conv-confirm">
              <div className="small">
                {isChannel
                  ? `정말 #${conversation.title ?? "channel"} 채널을 삭제하겠습니까? 대화가 지워지고 되돌릴 수 없습니다. 봇은 그대로 남습니다.`
                  : "이 대화의 메시지를 모두 지우겠습니까? 되돌릴 수 없습니다. 봇과 봇의 메모리는 그대로 남습니다."}
              </div>
              <div className="row" style={{ gap: 6, marginTop: 8 }}>
                <button className="btn small danger" onClick={() => void remove()}>{isChannel ? "삭제" : "지우기"}</button>
                <button className="btn small" onClick={() => setConfirming(false)}>취소</button>
              </div>
            </div>
          )}
          {error && <div className="small" role="alert" style={{ color: "#f87171", padding: "4px 10px" }}>{error}</div>}
        </div>
      )}
      {settings && <ChannelSettings conversation={conversation} boot={boot} refresh={refresh} onClose={() => setSettings(false)} />}
    </div>
  );
}

/** A channel's name, who answers, a line of context, and its members — all of it in one place. */
export function ChannelSettings({ conversation, boot, refresh, onClose }: {
  conversation: Conversation;
  boot: Bootstrap;
  refresh: () => void;
  onClose: () => void;
}): JSX.Element {
  const [title, setTitle] = useState(conversation.title ?? "");
  const [mode, setMode] = useState<Mode>(MODES.some((m) => m.value === conversation.responder_mode) ? (conversation.responder_mode as Mode) : "all");
  const [instructions, setInstructions] = useState(conversation.instructions ?? "");
  // in the order they were picked: the first is the one that answers alone under "첫 번째 봇만"
  const [members, setMembers] = useState<string[]>(boot.channelMembers.filter((m) => m.conversation_id === conversation.id).map((m) => m.bot_id));
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState("");

  const save = async (): Promise<void> => {
    setBusy(true);
    setSaved(false);
    setError("");
    try {
      await api.patchConversation(conversation.id, { title: title.trim(), responderMode: mode, instructions: instructions.trim() || null });
      await api.patchChannelMembers(conversation.id, members);
      setSaved(true);
      refresh();
    } catch (e) {
      setError(friendlyMessage(e instanceof Error ? e.message : String(e)));
    } finally {
      setBusy(false);
    }
  };
  const botName = (id: string) => boot.bots.find((b) => b.id === id);

  // Through a portal: this window opens from the chat header, whose backdrop-filter is the
  // containing block of anything fixed inside it — there the full-screen backdrop was 57 px tall
  // and the window hung off the top of the screen.
  return createPortal(
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <h3>채널 설정 — #{conversation.title ?? "channel"}</h3>
        <div className="form-grid">
          <label>이름</label>
          <input value={title} maxLength={80} onChange={(e) => setTitle(e.target.value)} placeholder="예: 배포팀" />
          <label>누가 답할지</label>
          <div>
            {MODES.map((m) => (
              <label key={m.value} className="row small" style={{ gap: 8, margin: "2px 0", cursor: "pointer" }}>
                <input type="radio" name={`mode-${conversation.id}`} checked={mode === m.value} onChange={() => setMode(m.value)} />
                <span><strong>{m.label}</strong> <span className="muted">{m.hint}</span></span>
              </label>
            ))}
          </div>
          <label>안내문</label>
          <textarea rows={2} maxLength={1000} value={instructions} onChange={(e) => setInstructions(e.target.value)} placeholder="멤버 봇이 함께 지켜야 할 것 (예: 짧게, 한국어로, 코드는 리뷰만)" />
          <label>멤버 봇</label>
          <div>
            <div className="chips">
              {boot.bots.map((b) => {
                const at = members.indexOf(b.id);
                return (
                  <button key={b.id} className={`chip ${at >= 0 ? "on" : ""}`}
                    onClick={() => setMembers((s) => (at >= 0 ? s.filter((x) => x !== b.id) : [...s, b.id]))}>
                    {at === 0 && mode === "lead" ? "⭐ " : ""}{b.emoji} {b.name}
                  </button>
                );
              })}
            </div>
            <div className="muted small">
              {members.length === 0
                ? "멤버가 없으면 아무도 답하지 않습니다."
                : mode === "lead"
                  ? `가장 먼저 고른 봇(${botName(members[0])?.name ?? "?"})만 답합니다.`
                  : mode === "all"
                    ? `답하는 순서: ${members.map((id) => botName(id)?.name ?? "?").join(" → ")}`
                    : `후보: ${members.map((id) => botName(id)?.name ?? "?").join(", ")} 중에서 모델이 고릅니다.`}
            </div>
          </div>
        </div>
        {error && <div className="small" role="alert" style={{ color: "#f87171" }}>{error}</div>}
        {saved && <div className="small" role="status">저장되었습니다.</div>}
        <div className="row" style={{ justifyContent: "flex-end", marginTop: 14, gap: 8 }}>
          <button className="btn" onClick={onClose}>닫기</button>
          <button className="btn primary" disabled={busy || !title.trim()} onClick={() => void save()}>저장</button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
