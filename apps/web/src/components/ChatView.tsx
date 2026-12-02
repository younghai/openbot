import React, { useEffect, useMemo, useRef, useState } from "react";
import { api, friendlyMessage } from "../api";
import { subscribe } from "../ws";
import type { Approval, Bootstrap, Job, Message, Prompt } from "../types";
import { MarkdownReadyContext, MessageText, cachedOpenUITheme, loadOpenUITheme, type OpenUITheme } from "./Markdown";
import { MemoryPanel } from "./MemoryPanel";
import type { UiActionEvent } from "./GenUICard";
import { LiveBrowserPanel } from "./LiveBrowserPanel";
import { EditBotModal } from "./EditBotModal";
import { ConversationActions } from "./ConversationActions";
import { getRecognition, MODEL_ERROR, toolSummary, type JobFailure, type LiveTool, type SpeechRecognitionLike } from "./chatViewHelpers";
import { MessageRow, SecretApproval, ToolCard } from "./MessageRow";
export function ChatView({
  conversationId,
  draft,
  boot,
  refresh,
  onOpenSettings,
  onOpenChat,
}: {
  conversationId: string;
  /** a question written elsewhere (the Files page after an upload), put in the box for the person to send or change */
  draft?: string;
  boot: Bootstrap;
  refresh: () => void;
  onOpenSettings?: () => void;
  onOpenChat?: (conversationId: string) => void;
}): JSX.Element {
  const conv = boot.conversations.find((c) => c.id === conversationId);
  const bot = boot.bots.find((b) => b.id === conv?.bot_id) ?? null;

  const [messages, setMessages] = useState<Message[]>([]);
  const [input, setInput] = useState(draft ?? "");
  const [liveDelta, setLiveDelta] = useState("");
  const [liveTools, setLiveTools] = useState<LiveTool[]>([]);
  const [activeJob, setActiveJob] = useState<Job | null>(null);
  const [failure, setFailure] = useState<JobFailure | null>(null);
  const [speakOn, setSpeakOn] = useState(false);
  const [callMode, setCallMode] = useState(false);
  const [listening, setListening] = useState(false);
  const [showMemory, setShowMemory] = useState(false);
  const [note, setNote] = useState("");
  const noteTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  /** a short-lived message in the header (skill proposal result, unsupported microphone) */
  const flashNote = (text: string): void => {
    setNote(text);
    if (noteTimer.current) clearTimeout(noteTimer.current);
    noteTimer.current = setTimeout(() => setNote(""), 7000);
  };
  useEffect(() => () => { if (noteTimer.current) clearTimeout(noteTimer.current); }, []);
  const [liveScreen, setLiveScreen] = useState(false);
  const [takeover, setTakeover] = useState(false);
  // null until the OpenUI chunk is in (see loadOpenUITheme); already loaded means no second pass
  const [openUITheme, setOpenUITheme] = useState<OpenUITheme | null>(() => cachedOpenUITheme());
  // a phone screen cannot fit the long placeholder: it wrapped and was cut off
  const [narrow, setNarrow] = useState(() => window.matchMedia("(max-width: 700px)").matches);
  useEffect(() => {
    const mq = window.matchMedia("(max-width: 700px)");
    const onChange = (e: MediaQueryListEvent): void => setNarrow(e.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);
  const [showEdit, setShowEdit] = useState(false);
  const [convApprovals, setConvApprovals] = useState<Approval[]>([]);
  const [interruptedJob, setInterruptedJob] = useState<Job | null>(null);
  const pendingApproval = useMemo(() => convApprovals.find((a) => a.status === "pending") ?? null, [convApprovals]);
  const approvalReceipts = useMemo(() => convApprovals.filter((a) => a.status !== "pending").slice(0, 5).reverse(), [convApprovals]);
  const [thinkingChars, setThinkingChars] = useState(0);
  const [savedPrompts, setSavedPrompts] = useState<Prompt[]>([]);
  const [promptMatches, setPromptMatches] = useState<Prompt[]>([]);
  const [promptIndex, setPromptIndex] = useState(0);
  const [pendingFiles, setPendingFiles] = useState<{ file: File; url: string }[]>([]);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const messagesRef = useRef<HTMLDivElement>(null);
  const bottomRef = useRef<HTMLDivElement>(null);
  const callModeRef = useRef(false);
  const speakOnRef = useRef(false);
  const recognitionRef = useRef<SpeechRecognitionLike | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  // follow new output only while the person is at the bottom; reading older messages is not interrupted
  const stickToBottom = useRef(true);

  callModeRef.current = callMode;
  speakOnRef.current = speakOn;

  const lastReloadAt = useRef(0);
  const loadMessages = () => {
    lastReloadAt.current = Date.now();
    api.messages(conversationId).then(setMessages).catch(() => undefined);
  };
  // A finished job refetches the conversation so the rows of tools that did not run appear. In the
  // usual case the answer's own event has just done that — the two events arrive together, and each
  // one used to refetch the whole conversation (measured: 4× per answer, growing with it).
  const reloadAfterJob = () => {
    if (Date.now() - lastReloadAt.current > 500) loadMessages();
  };
  const loadOlder = async (): Promise<void> => {
    const oldest = messages[0];
    if (!oldest) return;
    stickToBottom.current = false; // loading history upwards must not jump the view to the end
    const older = await api.messagesBefore(conversationId, oldest.created_at).catch(() => []);
    if (older.length > 0) setMessages((m) => [...older, ...m]);
  };

  useEffect(() => {
    api.prompts().then(setSavedPrompts).catch(() => setSavedPrompts([]));
    // the markdown chunk and the dark OpenUI theme are the same chunk: load it now, while the
    // messages load, and wrap the page as soon as it is in
    if (!cachedOpenUITheme()) {
      let alive = true;
      void loadOpenUITheme().then((Theme) => { if (alive) setOpenUITheme(() => Theme); });
      return () => { alive = false; };
    }
    return undefined;
  }, []);

  const bootJob = useMemo(
    () => boot.jobs.find((j) => j.conversation_id === conversationId && (j.status === "pending" || j.status === "running")) ?? null,
    [boot.jobs, conversationId]
  );
  const runningJob = activeJob ?? bootJob;

  useEffect(() => {
    setLiveDelta("");
    setLiveTools([]);
    setFailure(null);
    setPromptMatches([]);
    loadMessages();
    setActiveJob(bootJob);
    stickToBottom.current = true;
    // restore pending approvals and recent approval receipts for this conversation (single mount fetch)
    setConvApprovals([]);
    setInterruptedJob(null);
    api.approvals(undefined, conversationId).then((rows) => {
      setConvApprovals(rows.slice(0, 20));
    }).catch(() => undefined);
    // so does a job that failed or was interrupted while this view was closed
    if (!bootJob) {
      api.jobs().then((jobs) => {
        const last = jobs.find((j) => j.conversation_id === conversationId);
        if (last && last.status === "interrupted") {
          setInterruptedJob(last);
        } else if (last && (last.status === "error" || last.status === "cancelled")) {
          const raw = String(last.result ?? "");
          setFailure({ text: friendlyMessage(raw), cancelled: last.status === "cancelled", model: MODEL_ERROR.test(raw) || MODEL_ERROR.test(friendlyMessage(raw)) });
        }
      }).catch(() => undefined);
    }
    return subscribe((event) => {
      if (event.type === "chat.message" && event.conversationId === conversationId) {
        setLiveDelta("");
        setThinkingChars(0);
        loadMessages();
        if (event.role === "assistant") {
          if (speakOnRef.current || callModeRef.current) speak(event.content);
          if (callModeRef.current) setTimeout(() => startListening(), 400);
        }
      }
      if (event.type === "delta" && event.conversationId === conversationId) {
        setLiveDelta((d) => d + event.text);
        setThinkingChars(0);
      }
      if (event.type === "thinking" && event.conversationId === conversationId) setThinkingChars(event.chars);
      if ((event.type === "tool_start" || event.type === "tool_end") && event.conversationId === conversationId) {
        setLiveTools((tools) => {
          const idx = tools.findIndex((t) => t.tool === event.tool && t.result === undefined);
          if (event.type === "tool_start") return [...tools, { tool: event.tool, args: event.args }];
          if (idx >= 0) {
            const copy = [...tools];
            copy[idx] = { tool: event.tool, args: copy[idx].args, result: event.result };
            return copy;
          }
          return [...tools, { tool: event.tool, result: event.result }];
        });
      }
      if (event.type === "approval.requested" && event.approval.conversation_id === conversationId) {
        setConvApprovals((prev) => [event.approval, ...prev.filter((a) => a.id !== event.approval.id)].slice(0, 20));
        // voice approval during call mode: ask out loud, listen for yes/no
        if (callModeRef.current && event.approval) {
          handleVoiceApproval(event.approval);
        }
      }
      if (event.type === "approval.decided") {
        setConvApprovals((prev) =>
          prev.map((a) =>
            a.id === event.id
              ? { ...a, status: event.status, decided_at: Date.now() }
              : a
          )
        );
      }
      if (event.type === "queue.update" && event.job.conversation_id === conversationId) {
        const st = event.job.status;
        if (st === "pending" || st === "running") {
          setActiveJob(event.job);
          setInterruptedJob(null);
        } else if (st === "interrupted") {
          setActiveJob(null);
          setInterruptedJob(event.job);
        } else {
          setActiveJob(null);
          if (st === "retried" || st === "cancelled") setInterruptedJob((cur) => (cur?.id === event.job.id ? null : cur));
          setLiveTools([]);
          reloadAfterJob();
        }
      }
      // the server reports every failed job here; it used to be ignored, so a broken model left
      // the conversation looking as if nothing had happened
      if (event.type === "chat.error" && event.conversationId === conversationId) {
        const text = friendlyMessage(event.error);
        // "is this the model's fault" is judged on the raw error: the readable text keeps only
        // the last line of it ("model 'x' not found")
        setFailure({ text, cancelled: /중단|cancel/i.test(event.error), model: MODEL_ERROR.test(event.error) || MODEL_ERROR.test(text) });
        setLiveDelta("");
        setLiveTools([]);
        setThinkingChars(0);
        setActiveJob(null);
      }
      // the bot handed the browser to the person: the panel is where they do their part
      if (event.type === "takeover.started" && event.botId === bot?.id) { setTakeover(true); setLiveScreen(true); }
      if (event.type === "takeover.ended" && event.botId === bot?.id) setTakeover(false);
      // emptied from another window: what is on screen is gone
      if (event.type === "conversation.cleared" && event.conversationId === conversationId) { setFailure(null); setLiveTools([]); loadMessages(); }
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [conversationId]);

  useEffect(() => {
    const el = messagesRef.current;
    if (!el || !stickToBottom.current) return;
    el.scrollTop = el.scrollHeight;
  }, [messages.length, liveDelta, liveTools.length, Boolean(liveDelta)]);

  async function handleVoiceApproval(approval: { id: string; tool: string }): Promise<void> {
    const ask = "\ub3c4\uad6c " + approval.tool + "\uc744 \uc2e4\ud589\ud560\uae4c\uc694? \uc74c\uc73c\ub85c \ub2f5\ud574\uc8fc\uc138\uc694. \ud5c8\uc6a9\uac19\uc73c\uba74 \ud558\uac83\uc74c, \uac70\ubd80\uac19\uc73c\uba74 \uc544\ub2c8\uac83\uc74c";
    speak(ask);
    await new Promise((r) => setTimeout(r, Math.max(3000, ask.length * 100)));
    const Ctor = getRecognition();
    if (!Ctor) return;
    const rec = new Ctor();
    rec.lang = "ko-KR";
    rec.continuous = false;
    rec.interimResults = false;
    rec.onresult = (e) => {
      const said = e.results[0][0].transcript.toLowerCase();
      const yes = /\uc74c|\ud558\uac83|\ud5c8\uc6a9|\uc608|\uace0|\uc624\ucf00|ok|yes|allow/.test(said);
      const no = /\uc544\ub2c8|\uac70\ubd80|\ub188|\ub128|no|deny|stop/.test(said);
      if (yes && !no) {
        void api.approveTool(approval.id).catch(() => undefined);
        speak("\uc2b9\uc778\ud588\uc2b5\ub2c8\ub2e4");
      } else if (no) {
        void api.denyTool(approval.id).catch(() => undefined);
        speak("\uac70\ubd80\ud588\uc2b5\ub2c8\ub2e4");
      } else {
        speak("\uc798 \ubabb \uc54c\uc544\ub4e4\uc5c8\uc2b5\ub2c8\ub2e4. \ud654\uba74\uc5d0\uc11c \uacb0\uc815\ud574\uc8fc\uc138\uc694");
      }
    };
    rec.start();
    setTimeout(() => { try { rec.stop(); } catch { } }, 10000);
  }

  async function send(text: string): Promise<void> {
    const content = text.trim();
    if (!content && pendingFiles.length === 0) return;
    setInput("");
    setPromptMatches([]);
    setLiveDelta("");
    setThinkingChars(0);
    setLiveTools([]);
    setFailure(null);
    let attachments: { path: string; name?: string; contentType?: string }[] | undefined;
    try {
      if (pendingFiles.length > 0) {
        const uploaded = await Promise.all(pendingFiles.map((f) => api.uploadAttachment(f.file)));
        attachments = uploaded.map((u) => ({ path: u.path, name: u.name, contentType: u.contentType }));
      }
      pendingFiles.forEach((f) => URL.revokeObjectURL(f.url));
      setPendingFiles([]);
      await api.sendMessage(conversationId, content, attachments);
    } catch (e) {
      setInput(content); // a send that fails must not eat the draft
      throw e; // ErrorToast says why
    }
  }

  function addFiles(files: FileList | File[]): void {
    const imgs = [...files].filter((f) => f.type.startsWith("image/")).slice(0, 4 - pendingFiles.length);
    setPendingFiles((p) => [...p, ...imgs.map((file) => ({ file, url: URL.createObjectURL(file) }))]);
  }

  /** 제너러티브 UI 액션 (OpenUI 표준): open_url은 새 탭, 나머지는 대화로 되돌려 봇이 이어서 처리 */
  function handleUiAction(ev: UiActionEvent): void {
    if (ev.type === "open_url" && typeof ev.params?.url === "string") {
      window.open(ev.params.url, "_blank", "noopener,noreferrer");
      return;
    }
    const parts = [`[UI 액션: ${ev.type}]`];
    if (ev.humanFriendlyMessage) parts.push(String(ev.humanFriendlyMessage));
    if (ev.formName) parts.push(`form=${ev.formName}`);
    if (ev.formState && Object.keys(ev.formState).length > 0) parts.push(`입력값: ${JSON.stringify(ev.formState)}`);
    void send(parts.join(" "));
  }

  async function speak(text: string): Promise<void> {
    if (!text) return;
    const provider = bot?.tts_provider ?? "browser";
    const result = await api.tts(text, provider);
    if (result.audio) {
      const url = URL.createObjectURL(result.audio);
      if (!audioRef.current) {
        audioRef.current = new Audio();
      }
      audioRef.current.src = url;
      audioRef.current.onended = () => URL.revokeObjectURL(url);
      void audioRef.current.play().catch(() => undefined);
      return;
    }
    if (result.fallbackBrowser && "speechSynthesis" in window) {
      const utter = new SpeechSynthesisUtterance(text);
      utter.lang = "ko-KR";
      window.speechSynthesis.speak(utter);
    }
  }

  function startListening(): void {
    const Ctor = getRecognition();
    if (!Ctor) {
      flashNote("이 브라우저는 음성 인식을 지원하지 않습니다 (Chrome/Edge 권장)");
      setCallMode(false);
      return;
    }
    const rec = new Ctor();
    recognitionRef.current = rec;
    rec.lang = "ko-KR";
    rec.continuous = false;
    rec.interimResults = true;
    rec.onresult = (e) => {
      let interim = "";
      let final = "";
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const r = e.results[i];
        if (r.isFinal) final += r[0].transcript;
        else interim += r[0].transcript;
      }
      setInput(final || interim);
      if (final) {
        setListening(false);
        void send(final);
      }
    };
    rec.onend = () => setListening(false);
    rec.onerror = () => setListening(false);
    rec.start();
    setListening(true);
  }

  function toggleCall(): void {
    if (callMode) {
      setCallMode(false);
      recognitionRef.current?.stop();
      window.speechSynthesis?.cancel();
      audioRef.current?.pause();
      setListening(false);
    } else {
      setCallMode(true);
      setSpeakOn(true);
      startListening();
    }
  }

  // "/": offer saved prompts while the slash word is being typed. It used to paste the first
  // saved prompt the moment "/" was typed, so the others could never be chosen.
  const updatePromptMatches = (value: string): void => {
    const word = value.startsWith("/") ? value.slice(1) : null;
    if (savedPrompts.length > 0 && word !== null && !/\s/.test(word)) {
      setPromptMatches(savedPrompts.filter((p) => p.title.toLowerCase().startsWith(word.toLowerCase())));
      setPromptIndex(0);
    } else {
      setPromptMatches([]);
    }
  };
  const pickPrompt = (p: Prompt): void => {
    setInput(p.content);
    setPromptMatches([]);
    inputRef.current?.focus();
  };

  if (!conv) return <div className="page muted">대화를 찾을 수 없습니다</div>;
  const ready = openUITheme !== null;

  const approvalArgs = (() => {
    try { return pendingApproval ? (JSON.parse(pendingApproval.args ?? "{}") as Record<string, unknown>) : {}; } catch { return {}; }
  })();
  const isDM = conv?.kind !== "channel";
  const paused = bot?.status === "paused";
  // shown only for the permissive preset: the person should know this bot runs tools unasked
  const workshop = bot?.policy_preset === "workshop";

  const page = (
    <div className="chat-page">
      <MarkdownReadyContext.Provider value={ready}>
      <header className="chat-header">
        <div className="chat-title">
          {/* a direct conversation is with the bot: its name, not the topic of the first exchange */}
          {isDM ? <>{bot?.emoji ?? "🤖"} {bot?.name ?? "봇"}</> : <># {conv.title ?? "채널"}</>}
          {bot && (
            <span className={`badge ${paused ? "warn" : "ok"}`}>{paused ? "일시정지" : "활동 중"}</span>
          )}
          {workshop && <span className="badge warn" title="이 봇은 '로컬 작업장' 정책입니다: 터미널·파일 쓰기·파이썬 실행을 묻지 않고 합니다. 봇 편집에서 바꿀 수 있습니다.">터미널 자동 허용</span>}
          {bot && (
            <span className="muted small">
              {boot.providers.find((p) => p.id === bot.provider_id)?.name
                ?? boot.providers.find((p) => p.is_default === 1)?.name
                ?? "mock"} ·{" "}
              {boot.computers.find((c) => c.id === bot.computer_id)?.name ?? "Team Computer"}
            </span>
          )}
        </div>
        <div className="chat-actions">
          {bot && (
            <button className="icon-btn" title={paused ? "재개" : "일시정지"} onClick={() => void api.patchBot(bot.id, { status: paused ? "active" : "paused" }).then(refresh)}>
              {paused ? "▶" : "⏸"}
            </button>
          )}
          {bot && isDM && (
            <button
              className="icon-btn"
              title="이 대화에서 스킬 배우기 — 완성된 절차를 로컬 모델로 증류해 제안"
              onClick={async () => {
                flashNote("분석 중…");
                const r = await api.proposeSkill(conversationId).catch((e) => ({ ok: false, error: friendlyMessage(e instanceof Error ? e.message : String(e)) }) as const);
                flashNote(r.ok ? `제안 완료: ${r.proposal?.name} — 설정 → 스킬 학습에서 검토` : r.error ?? "제안 실패");
              }}
            >🎓</button>
          )}
          {note && <span className="muted small header-note">{note}</span>}
          {bot && <button className={`icon-btn ${speakOn ? "on" : ""}`} title="응답 읽어주기" onClick={() => setSpeakOn(!speakOn)}>🔊</button>}
          {bot && <button className={`icon-btn ${liveScreen ? "on" : ""}`} title="라이브 브라우저 — 봇 화면 보기·제어권 이관" onClick={() => setLiveScreen(!liveScreen)}>🖥️</button>}
          {bot && <button className={`icon-btn call ${callMode ? "on" : ""}`} title="통화" onClick={toggleCall}>📞</button>}
          {bot && <button className={`icon-btn ${showMemory ? "on" : ""}`} title="메모리" onClick={() => setShowMemory(!showMemory)}>🧠</button>}
          {bot && <button className="icon-btn" title="봇 편집" onClick={() => setShowEdit(true)}>✏️</button>}
          {conv && <ConversationActions conversation={conv} boot={boot} refresh={refresh} onCleared={loadMessages} />}
        </div>
      </header>
      {showEdit && bot && <EditBotModal boot={boot} bot={bot} onClose={() => setShowEdit(false)} refresh={refresh} onOpenChat={onOpenChat} />}

      {callMode && (
        <div className="call-banner">
          통화 중 — 말하면 봇이 듣고 답변을 소리로 읽어줍니다
          <button className="btn danger" onClick={toggleCall}>끊기</button>
        </div>
      )}

      {/* a paused bot keeps its queue: say so, instead of showing "대기 중…" with no reason */}
      {paused && (
        <div className="call-banner paused-banner" role="status">
          ⏸ 이 봇은 일시정지 상태입니다. 보낸 메시지는 재개할 때까지 대기열에 쌓입니다.
          <button className="btn small primary" onClick={() => void api.patchBot(bot!.id, { status: "active" }).then(refresh)}>▶ 지금 재개</button>
        </div>
      )}

      <div className={`chat-body ${showMemory ? "with-panel" : ""}`}>
        <div
          className="messages"
          ref={messagesRef}
          onScroll={(e) => {
            const el = e.currentTarget;
            stickToBottom.current = el.scrollTop + el.clientHeight >= el.scrollHeight - 80;
          }}
        >
          {messages.length >= 60 && (
            <div className="load-more">
              <button className="btn small" onClick={() => void loadOlder()}>이전 메시지 불러오기</button>
            </div>
          )}
          {messages.length === 0 && (
            <div className="muted empty-chat">
              첫 메시지를 보내보세요.
              <br />
              {bot && !bot.provider_id && !boot.providers.some((p) => p.is_default === 1)
                ? <>모델이 연결되지 않아 아직 mock 봇입니다 — 도구 흐름을 시연합니다. 실제 모델은 <b>설정 · 관리 → 설정</b>에서 연결하세요. 예: "terminal 로 run 해줘", "이것 좀 remember 해줘"</>
                : <>무엇을 도와줄까요? 예: "이것 좀 기억해줘", "오늘 AI 뉴스 찾아줘", "파이썬으로 이것 계산해줘"</>}
            </div>
          )}
          {messages.map((m) => (
            <MessageRow key={m.id} m={m} bots={boot.bots} onAction={handleUiAction} />
          ))}
          {liveTools.map((t, i) => (
            <ToolCard key={`live-${i}-${t.tool}`} name={t.tool} args={t.args} result={t.result} pending={t.result === undefined} onAction={handleUiAction} />
          ))}
          {approvalReceipts.map((r) => {
            let parsedArgs: Record<string, unknown> = {};
            try { parsedArgs = JSON.parse(r.args ?? "{}") as Record<string, unknown>; } catch { /* ignore */ }
            const label = r.status === "approved" ? "승인됨" : r.status === "denied" ? "거부됨" : "만료됨";
            const cls = r.status === "approved" ? "ok" : r.status === "denied" ? "bad" : "warn";
            return (
              <div key={`receipt-${r.id}`} className="card small" style={{ padding: "8px 12px", margin: "6px 0", opacity: 0.9 }}>
                <div className="row" style={{ justifyContent: "space-between", gap: 8 }}>
                  <span>
                    <span className={`badge ${cls}`} style={{ marginRight: 6 }}>{label}</span>
                    <code>{r.tool}</code>{" "}
                    <span className="muted">{toolSummary(r.tool, parsedArgs)}</span>
                  </span>
                  {r.decided_at && <span className="muted">{new Date(r.decided_at).toLocaleTimeString()}</span>}
                </div>
              </div>
            );
          })}
          {pendingApproval && (
            <div className="card approval-banner" role="region" aria-label="도구 승인 요청" style={{ padding: "10px 14px", margin: "8px 0", borderColor: "var(--warn, #fbbf24)" }}>
              {pendingApproval.tool === "computer.request_secret" ? (
                <div className="row" style={{ flexWrap: "wrap", gap: 8 }}>
                  <SecretApproval
                    approval={pendingApproval}
                    onDone={() => {
                      setConvApprovals((prev) => prev.map((a) => (a.id === pendingApproval.id ? { ...a, status: "approved", decided_at: Date.now() } : a)));
                      loadMessages();
                    }}
                  />
                </div>
              ) : (
                <>
                  <div className="row" style={{ justifyContent: "space-between", flexWrap: "wrap", gap: 8 }}>
                    <span>
                      {pendingApproval.tool === "computer.request_help"
                        ? <>🙋 봇이 도움을 요청합니다 — <strong>{String(approvalArgs.reason ?? "")}</strong> <span className="muted small">승인하면 라이브 브라우저가 열리고, 직접 수행 후 반납하면 이어서 진행합니다.</span></>
                        : <>🔒 <code>{pendingApproval.tool}</code> 실행 승인 대기 중 <span className="muted small">{toolSummary(pendingApproval.tool, approvalArgs)}</span></>}
                    </span>
                    <div className="row" style={{ gap: 6 }}>
                      <button
                        className="btn primary small"
                        onClick={() => void api.approveTool(pendingApproval.id, "once").then(() =>
                          setConvApprovals((prev) => prev.map((a) => (a.id === pendingApproval.id ? { ...a, status: "approved", decided_at: Date.now() } : a)))
                        )}
                      >
                        {pendingApproval.tool === "computer.request_help" ? "내가 직접 하겠습니다" : "승인"}
                      </button>
                      {pendingApproval.tool !== "computer.request_help" && (
                        <button
                          className="btn small"
                          onClick={() => void api.approveTool(pendingApproval.id, "conversation").then(() =>
                            setConvApprovals((prev) => prev.map((a) => (a.id === pendingApproval.id ? { ...a, status: "approved", decided_at: Date.now() } : a)))
                          )}
                        >
                          이 대화 허용
                        </button>
                      )}
                      <button
                        className="btn danger small"
                        onClick={() => void api.denyTool(pendingApproval.id).then(() =>
                          setConvApprovals((prev) => prev.map((a) => (a.id === pendingApproval.id ? { ...a, status: "denied", decided_at: Date.now() } : a)))
                        )}
                      >
                        {pendingApproval.tool === "computer.request_help" ? "할 수 없음" : "거부"}
                      </button>
                    </div>
                  </div>
                  <details style={{ marginTop: 6 }}>
                    <summary className="muted small">서버 기록 실행 인자 보기</summary>
                    <pre className="small" style={{ marginTop: 4, overflowX: "auto" }}>{JSON.stringify(approvalArgs, null, 2)}</pre>
                  </details>
                </>
              )}
            </div>
          )}
          {interruptedJob && (
            <div className="card" role="status" style={{ padding: "10px 14px", margin: "8px 0", borderColor: "var(--warn, #fbbf24)" }}>
              <div className="row" style={{ justifyContent: "space-between", flexWrap: "wrap", gap: 8 }}>
                <div>
                  <strong className="small">중단된 작업</strong>
                  <div className="muted small">{interruptedJob.result || "서버 재시작으로 중단되었습니다. 이미 수행된 작업을 확인한 뒤 재시도하세요."}</div>
                </div>
                <div className="row" style={{ gap: 6 }}>
                  <button className="btn primary small" onClick={() => void api.retryJob(interruptedJob.id).then(() => setInterruptedJob(null))}>리뷰 후 재시도</button>
                  <button className="btn small" onClick={() => void api.dismissJob(interruptedJob.id).then(() => setInterruptedJob(null))}>무시</button>
                </div>
              </div>
            </div>
          )}
          {(liveDelta || runningJob || thinkingChars > 0) && (
            <div className="msg assistant">
              <div className="avatar">{bot?.emoji ?? "🤖"}</div>
              <div className={`bubble typing ${liveDelta ? "md" : ""}`}>
                {liveDelta ? <MessageText text={liveDelta} /> : thinkingChars > 0 ? `🧠 생각 중… (${thinkingChars.toLocaleString()}자)` : "…"}
                {liveDelta && <span className="caret" />}
              </div>
              {runningJob && (
                <button className="btn small stop-btn" title="이 응답을 중지합니다" onClick={() => void api.cancelJob(runningJob.id)}>■ 중지</button>
              )}
            </div>
          )}
          {!liveDelta && runningJob && runningJob.status === "pending" && (
            <div className="muted small queue-line">다른 작업이 끝나면 시작합니다…</div>
          )}
          {failure && (
            <div className={`msg failure ${failure.cancelled ? "cancelled" : ""}`} role={failure.cancelled ? "status" : "alert"}>
              <div className="bubble">
                <strong>{failure.cancelled ? "■ 중단했습니다" : "⚠️ 응답하지 못했습니다"}</strong>
                <div className="small">{failure.text}</div>
                {!failure.cancelled && failure.model && (
                  <button className="btn small" onClick={onOpenSettings}>모델 설정으로 →</button>
                )}
              </div>
            </div>
          )}
          <div ref={bottomRef} />
        </div>
        {showMemory && bot && <MemoryPanel botId={bot.id} />}
        {liveScreen && bot && (
          <LiveBrowserPanel
            computerId={bot.computer_id ?? boot.computers[0]?.id ?? ""}
            botId={bot.id}
            botName={bot.name}
            takeoverActive={takeover}
            onClose={() => setLiveScreen(false)}
          />
        )}
      </div>

      <footer className="chat-input">
        <input
          ref={fileInputRef}
          type="file"
          accept="image/*"
          multiple
          style={{ display: "none" }}
          onChange={(e) => {
            if (e.target.files?.length) addFiles(e.target.files);
            e.target.value = "";
          }}
        />
        <button className="icon-btn" title="이미지 첨부 (비전)" onClick={() => fileInputRef.current?.click()}>📎</button>
        <button className={`icon-btn mic ${listening ? "on" : ""}`} title="받아쓰기" onClick={() => (listening ? recognitionRef.current?.stop() : startListening())}>
          🎤
        </button>
        {promptMatches.length > 0 && (
          <div className="prompt-picker" role="listbox" aria-label="저장된 프롬프트">
            {promptMatches.map((p, i) => (
              <button
                key={p.id}
                type="button"
                role="option"
                aria-selected={i === promptIndex}
                className={`prompt-item ${i === promptIndex ? "active" : ""}`}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => pickPrompt(p)}
              >
                <strong>/{p.title}</strong>
                <span className="muted small">{p.content.slice(0, 80)}</span>
              </button>
            ))}
            <div className="muted small prompt-hint">↑↓ 선택 · Enter 로 입력란에 넣기 · Esc 닫기</div>
          </div>
        )}
        <textarea
          ref={inputRef}
          value={input}
          placeholder={listening ? "듣고 있습니다…" : narrow ? "메시지 입력" : savedPrompts.length > 0 ? "메시지 입력 (Enter 전송 · / 로 저장한 프롬프트)" : "메시지 입력 (Enter 전송, 이미지 붙여넣기 가능)"}
          onChange={(e) => {
            setInput(e.target.value);
            updatePromptMatches(e.target.value);
          }}
          onPaste={(e) => {
            const files = [...(e.clipboardData?.files ?? [])];
            if (files.length > 0) {
              e.preventDefault();
              addFiles(files);
            }
          }}
          onKeyDown={(e) => {
            // Enter that confirms a hangul/ime composition is not "send"
            if (e.nativeEvent.isComposing) return;
            if (promptMatches.length > 0) {
              if (e.key === "ArrowDown") { e.preventDefault(); setPromptIndex((i) => (i + 1) % promptMatches.length); return; }
              if (e.key === "ArrowUp") { e.preventDefault(); setPromptIndex((i) => (i - 1 + promptMatches.length) % promptMatches.length); return; }
              if (e.key === "Enter" || e.key === "Tab") { e.preventDefault(); pickPrompt(promptMatches[promptIndex]); return; }
              if (e.key === "Escape") { e.preventDefault(); setPromptMatches([]); return; }
            }
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              void send(e.currentTarget.value);
            }
          }}
          rows={2}
        />
        <button className="btn primary" disabled={!input.trim() && pendingFiles.length === 0} onClick={() => void send(input)}>
          전송
        </button>
        {pendingFiles.length > 0 && (
          <div className="attach-preview">
            {pendingFiles.map((f, i) => (
              <span key={f.url} className="attach-chip">
                <img src={f.url} alt={f.file.name} />
                <button className="attach-x" onClick={() => { URL.revokeObjectURL(f.url); setPendingFiles((p) => p.filter((_, j) => j !== i)); }}>×</button>
              </span>
            ))}
          </div>
        )}
      </footer>
      </MarkdownReadyContext.Provider>
    </div>
  );
  // once the chunk is in, the whole chat sits under the dark OpenUI theme (code blocks, cards)
  return openUITheme ? React.createElement(openUITheme, null, page) : page;
}
