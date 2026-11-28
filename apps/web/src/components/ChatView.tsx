import React, { useEffect, useMemo, useRef, useState } from "react";
import { api, friendlyMessage, mediaUrl } from "../api";
import { subscribe } from "../ws";
import type { Approval, Bootstrap, Job, Message, Prompt } from "../types";
import { MarkdownReadyContext, MessageText, cachedOpenUITheme, loadOpenUITheme, type OpenUITheme } from "./Markdown";
import { MemoryPanel } from "./MemoryPanel";
import type { UiActionEvent } from "./GenUICard";
import { LiveBrowserPanel } from "./LiveBrowserPanel";
import { EditBotModal } from "./EditBotModal";
import { ConversationActions } from "./ConversationActions";

/**
 * A GenUI card is drawn only when the model calls ui.render, yet importing its library up front
 * carried the whole thing into the first load of every page: 550 kB (gzip) of syntax highlighter
 * languages, icons and math typesetting on top of 35 kB of app code (measured by building with
 * one chunk per package). It loads with the first card now.
 */
const GenUICard = React.lazy(() => import("./GenUICard").then((m) => ({ default: m.GenUICard })));

/* --- minimal Web Speech typings (not in TS DOM lib) --- */
interface SpeechRecognitionEventLike {
  resultIndex: number;
  results: { length: number; [i: number]: { isFinal: boolean; 0: { transcript: string } } };
}
interface SpeechRecognitionLike {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onresult: ((e: SpeechRecognitionEventLike) => void) | null;
  onend: (() => void) | null;
  onerror: ((e: unknown) => void) | null;
  start: () => void;
  stop: () => void;
}
type SpeechRecognitionCtor = new () => SpeechRecognitionLike;

function getRecognition(): SpeechRecognitionCtor | null {
  const w = window as unknown as { SpeechRecognition?: SpeechRecognitionCtor; webkitSpeechRecognition?: SpeechRecognitionCtor };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

interface LiveTool {
  tool: string;
  args?: Record<string, unknown>;
  result?: unknown;
}

/** Why a job stopped without an answer. Shown in the conversation until the next message. */
interface JobFailure {
  text: string;
  cancelled: boolean;
  model: boolean;
}
const MODEL_ERROR = /model provider|provider HTTP|does not support|ECONNREFUSED|fetch failed|ollama|timed out|HTTP (?:400|401|403|404|429|5\d\d)|\bmodel\b[^\n]*\b(?:not found|not exist|does not)/i;

/** What a tool was asked to do, in one line: the part of a call a person actually wants to check. */
function toolSummary(name: string, args: Record<string, unknown> | undefined): string | null {
  if (!args) return null;
  const text = (v: unknown): string => (typeof v === "string" ? v : v == null ? "" : JSON.stringify(v));
  const pick = (key: string): string | null => {
    const v = args[key];
    return v === undefined || v === null || v === "" ? null : text(v);
  };
  const first = (...keys: string[]): string | null => {
    for (const k of keys) {
      const v = pick(k);
      if (v) return v;
    }
    return null;
  };
  if (name === "routine.create") return [pick("cron"), pick("name") ?? pick("prompt")].filter(Boolean).join(" · ");
  if (name === "browser.type") return [pick("selector"), pick("text")].filter(Boolean).join("  ←  ");
  return first("command", "code", "url", "query", "question", "reason", "label", "path", "name");
}

type Automation = { label: string; detail: string };

/** A user-role row the platform sent itself (a routine, a task, a trigger), not something a person typed. */
function automationOf(m: Message): Automation | null {
  const routine = /^\[routine: ([^\]]+)\][ \t]*([\s\S]*)$/.exec(m.content);
  if (routine) return { label: `⏰ 루틴「${routine[1]}」이 보낸 메시지`, detail: routine[2] };
  const task = /^\[TASK [^\]]+\][ \t]*([^\n]*)/.exec(m.content);
  if (task) return { label: `📋 작업 실행 지시 — ${task[1]}`, detail: m.content.replace(/^[^\n]*\n?/, "") };
  const trigger = /^\[trigger: ([^\]]+)\][ \t]*([\s\S]+)$/.exec(m.content);
  if (trigger) return { label: `⚡ 이벤트「${trigger[1]}」이 보낸 메시지`, detail: trigger[2] };
  return null;
}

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
  const members = boot.channelMembers.filter((m) => m.conversation_id === conversationId).map((m) => m.bot_id);
  const botsInConv = conv?.kind === "channel" ? boot.bots.filter((b) => members.includes(b.id)) : bot ? [bot] : [];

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
  const [pendingApproval, setPendingApproval] = useState<Approval | null>(null);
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
    // a pending approval may have been requested while this view was closed — restore it
    api.approvals("pending").then((rows) => {
      const mine = rows.find((r) => r.conversation_id === conversationId);
      if (mine) setPendingApproval(mine);
    }).catch(() => undefined);
    // so does a job that failed while this view was closed: without this the conversation
    // showed the question and then nothing (measured: first run on a broken model)
    if (!bootJob) {
      api.jobs().then((jobs) => {
        const last = jobs.find((j) => j.conversation_id === conversationId);
        if (last && (last.status === "error" || last.status === "cancelled")) {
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
        setPendingApproval(event.approval);
        // voice approval during call mode: ask out loud, listen for yes/no
        if (callModeRef.current && event.approval) {
          handleVoiceApproval(event.approval);
        }
      }
      if (event.type === "approval.decided") {
        setPendingApproval((p) => (p && p.id === event.id ? null : p));
      }
      if (event.type === "queue.update" && event.job.conversation_id === conversationId) {
        const st = event.job.status;
        if (st === "pending" || st === "running") {
          setActiveJob(event.job);
        } else {
          setActiveJob(null);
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

      {pendingApproval && (
        <div className="call-banner approval-banner">
          {pendingApproval.tool === "computer.request_secret" ? (
            <SecretApproval
              approval={pendingApproval}
              onDone={() => { setPendingApproval(null); loadMessages(); }}
            />
          ) : (
            <>
              <span>
                {pendingApproval.tool === "computer.request_help"
                  ? <>🙋 봇이 도움을 요청합니다 — <strong>{String(approvalArgs.reason ?? "")}</strong> <span className="muted small">승인하면 라이브 브라우저가 열리고, 그 단계를 직접 한 뒤 반납하면 봇이 이어서 진행합니다.</span></>
                  : <>🔒 <code>{pendingApproval.tool}</code> 실행 승인 대기 중 <span className="muted small">{toolSummary(pendingApproval.tool, approvalArgs)}</span></>}
              </span>
              <button className="btn primary small" onClick={() => void api.approveTool(pendingApproval.id).then(() => setPendingApproval(null))}>
                {pendingApproval.tool === "computer.request_help" ? "내가 직접 하겠습니다" : "승인"}
              </button>
              <button className="btn danger small" onClick={() => void api.denyTool(pendingApproval.id).then(() => setPendingApproval(null))}>
                {pendingApproval.tool === "computer.request_help" ? "할 수 없음" : "거부"}
              </button>
            </>
          )}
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

/** The approval card for one secret field: the value goes to the page's input, never to the model. */
function SecretApproval({ approval, onDone }: { approval: Approval; onDone: () => void }): JSX.Element {
  const [value, setValue] = useState("");
  let args: { label?: string } = {};
  try { args = JSON.parse(approval.args ?? "{}") as { label?: string }; } catch { /* show the generic label */ }
  return (
    <>
      <span>🔑 봇이 필요로 하는 값: <strong>{args.label ?? "기밀 값"}</strong> — 여기에 입력한 값은 페이지의 해당 칸으로 바로 들어가고, 봇은 보지 못합니다.</span>
      <input
        type="password"
        autoComplete="off"
        placeholder={args.label ?? "기밀 값"}
        value={value}
        onChange={(e) => setValue(e.target.value)}
        style={{ width: 200 }}
      />
      <button
        className="btn primary small"
        disabled={!value}
        onClick={() => void api.browserSecret(approval.id, value).then(onDone)}
      >
        입력하고 계속
      </button>
      <button className="btn danger small" onClick={() => void api.denyTool(approval.id).then(onDone)}>거부</button>
    </>
  );
}

function FeedbackRow({ m }: { m: Message }): JSX.Element {
  // the pressed button has to stay pressed: nothing on screen used to change after a click
  const [mine, setMine] = useState<"up" | "down" | null>(m.feedback ?? null);
  const rate = async (rating: "up" | "down"): Promise<void> => {
    const next = mine === rating ? null : rating;
    setMine(next);
    try {
      const r = await api.sendFeedback(m.id, m.conversation_id, m.bot_id, rating);
      setMine(r.removed ? null : r.rating ?? next);
    } catch (e) {
      setMine(m.feedback ?? null);
      throw e;
    }
  };
  return (
    <div className="feedback-row">
      <button className={`icon-btn feedback ${mine === "up" ? "on" : ""}`} title="좋아요" aria-pressed={mine === "up"} onClick={() => void rate("up")}>👍</button>
      <button className={`icon-btn feedback ${mine === "down" ? "on" : ""}`} title="별로예요" aria-pressed={mine === "down"} onClick={() => void rate("down")}>👎</button>
    </div>
  );
}

function MessageRow({ m, bots, onAction }: { m: Message; bots: Bootstrap["bots"]; onAction?: (event: UiActionEvent) => void }): JSX.Element | null {
  if (m.role === "system") {
    return <div className="compact-note">💬 이전 대화 요약으로 압축됨</div>;
  }
  if (m.role === "tool") {
    let result: unknown = m.tool_result;
    try {
      result = JSON.parse(m.tool_result ?? "");
    } catch {
      /* keep raw */
    }
    let args: Record<string, unknown> | undefined;
    try {
      args = m.tool_args ? (JSON.parse(m.tool_args) as Record<string, unknown>) : undefined;
    } catch {
      args = undefined;
    }
    return <ToolCard name={m.tool_name ?? "?"} args={args} result={result} onAction={onAction} />;
  }
  const bot = bots.find((b) => b.id === m.bot_id);
  if (m.role === "user") {
    // a routine/task/trigger is the platform talking to the bot: show what started the run,
    // not what looks like a message from the person prefixed with "[routine: */5 * * * *]".
    // These rows carry the bot's id, so they are recognised by their text, not by "no bot".
    const automation = automationOf(m);
    if (automation) {
      return (
        <div className="msg automation">
          <details>
            <summary>{automation.label}</summary>
            <pre className="small">{automation.detail}</pre>
          </details>
        </div>
      );
    }
  }
  if (m.role === "user" && !m.bot_id) {
    let attachments: { path: string; name?: string }[] = [];
    try {
      const meta = m.meta ? (JSON.parse(m.meta) as { attachments?: { path: string; name?: string }[] }) : {};
      attachments = meta.attachments ?? [];
    } catch {
      /* no attachments */
    }
    return (
      <div className="msg user">
        <div className="bubble">
          {attachments.length > 0 && (
            <div className="attach-row">
              {attachments.map((a) => (
                // through mediaUrl: with an access token set, a bare path is refused and the thumbnail breaks
                <img key={a.path} className="attach-thumb" src={mediaUrl(`/api/media/${a.path}`)} alt={a.name ?? "첨부 이미지"} />
              ))}
            </div>
          )}
          {m.content.startsWith("[delegated by") ? <em className="muted">{m.content.split("]")[0]}]</em> : null}{" "}
          {m.content.replace(/^\[delegated by [^\]]+\]\s*/, "")}
        </div>
      </div>
    );
  }
  return (
    <div className="msg assistant">
      <div className="avatar">{bot?.emoji ?? "🤖"}</div>
      <div className="bubble md">{m.content ? <MessageText text={m.content} /> : <span className="muted">(도구 호출 턴)</span>}</div>
      {m.content && <FeedbackRow m={m} />}
    </div>
  );
}

function ToolCard({ name, args, result, pending, onAction }: { name: string; args?: Record<string, unknown>; result?: unknown; pending?: boolean; onAction?: (event: UiActionEvent) => void }): JSX.Element {
  const [open, setOpen] = useState(false);
  const mediaPaths: string[] = [];
  if (result && typeof result === "object") {
    for (const value of Object.values(result as Record<string, unknown>)) {
      if (typeof value === "string" && value.startsWith("/api/media/")) mediaPaths.push(value);
    }
  }
  const failed = Boolean(result && typeof result === "object" && (result as { error?: unknown }).error);
  const summary = toolSummary(name, args);

  // a question to the person is not a tool call to collapse: show it, with its choices
  if (name === "ask_person") {
    const question = String(args?.question ?? "");
    const options = String(args?.options ?? "").split(/[,，]/).map((s) => s.trim()).filter(Boolean);
    const asked = Boolean(result && typeof result === "object" && (result as { asked?: unknown }).asked);
    return (
      <div className={`tool-card ask-card ${failed ? "error" : ""}`}>
        <div className="ask-q">🙋 <strong>봇의 질문</strong> — {question || "질문을 준비하는 중…"}</div>
        {options.length > 0 && (
          <div className="chips">
            {options.map((o) => <span key={o} className="chip static">{o}</span>)}
          </div>
        )}
        <div className="muted small">
          {pending ? "질문을 보내는 중…" : asked ? "아래 입력란에 답하면 봇이 이어서 진행합니다." : failed ? "질문이 전달되지 않았습니다 (승인되지 않음)." : ""}
        </div>
      </div>
    );
  }

  // Generative UI: render OpenUI Lang output as rich components
  if (name === "ui.render" && result && typeof result === "object") {
    const r = result as { rendered?: boolean; code?: string };
    if (r.rendered && r.code) {
      return (
        <div className="genui-wrapper">
          <React.Suspense fallback={<div className="genui-card md-loading" aria-busy="true" />}>
            <GenUICard code={r.code} onAction={onAction} />
          </React.Suspense>
        </div>
      );
    }
  }
  return (
    <div className={`tool-card ${pending ? "pending" : ""} ${failed ? "error" : ""}`}>
      <button className="tool-head" onClick={() => setOpen(!open)} title={summary ?? name}>
        <span className="tool-icon">{pending ? "⏳" : failed ? "⚠️" : "🔧"}</span> {name}{pending ? " 실행 중…" : ""}
      </button>
      {/* the call itself (command, code, page) is what a person wants to see; it used to be hidden */}
      {summary && !pending && <pre className="tool-summary">{summary.length > 400 ? summary.slice(0, 400) + " …" : summary}</pre>}
      {mediaPaths.map((p) => (
        <img key={p} className="attachment" src={mediaUrl(p)} alt={`${name} 결과 이미지`} />
      ))}
      {open && <pre className="tool-body">{result === undefined ? "(대기 중)" : JSON.stringify(result, null, 2).slice(0, 4000)}</pre>}
    </div>
  );
}
