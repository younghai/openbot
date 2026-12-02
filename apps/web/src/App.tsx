import React, { useCallback, useEffect, useRef, useState } from "react";
import { api, authToken, friendlyMessage, UnauthorizedError } from "./api";
import { subscribe } from "./ws";
import type { Bootstrap, BotTemplate, NotificationRow } from "./types";
import { ChatView } from "./components/ChatView";
import { Welcome } from "./components/Welcome";
import { prefetchOpenUI } from "./components/Markdown";

/**
 * The pages nobody opens first. The entry keeps what the first screen is — a conversation, or the
 * page that makes the first bot — and each other page arrives in its own chunk on the way there.
 * Eager, they were 83 kB (gzip) before the last of the settings pages had been written.
 */
const Channels = React.lazy(() => import("./components/Channels").then((m) => ({ default: m.Channels })));
const Computers = React.lazy(() => import("./components/Computers").then((m) => ({ default: m.Computers })));
const Routines = React.lazy(() => import("./components/Routines").then((m) => ({ default: m.Routines })));
const ToolSources = React.lazy(() => import("./components/ToolSources").then((m) => ({ default: m.ToolSources })));
const Settings = React.lazy(() => import("./components/Settings").then((m) => ({ default: m.Settings })));
const AuditLog = React.lazy(() => import("./components/AuditLog").then((m) => ({ default: m.AuditLog })));
const Inbox = React.lazy(() => import("./components/Inbox").then((m) => ({ default: m.Inbox })));
const Board = React.lazy(() => import("./components/Board").then((m) => ({ default: m.Board })));
const Dashboard = React.lazy(() => import("./components/Dashboard").then((m) => ({ default: m.Dashboard })));
const Files = React.lazy(() => import("./components/Files").then((m) => ({ default: m.Files })));
const Wizard = React.lazy(() => import("./components/Wizard").then((m) => ({ default: m.Wizard })));
const SearchModal = React.lazy(() => import("./components/SearchModal").then((m) => ({ default: m.SearchModal })));

export type Page =
  | { kind: "chat"; conversationId: string; draft?: string }
  | { kind: "welcome" }
  | { kind: "channels" }
  | { kind: "board" }
  | { kind: "inbox" }
  | { kind: "dashboard" }
  | { kind: "files" }
  | { kind: "computers" }
  | { kind: "routines" }
  | { kind: "sources" }
  | { kind: "settings" }
  | { kind: "audit" };

const LAST_CHAT_KEY = "openbotLastChat";

/**
 * Where the app opens: the conversation the user was last in, else the first bot's. The start page
 * used to be the channels page for everyone, so a returning user with bots and conversations landed
 * on "채널이 없습니다" every time (measured). A remembered conversation that no longer exists is
 * not found here and falls through to the first one. With nothing to open yet, the page that
 * makes the first bot.
 */
function landingPage(boot: Bootstrap): Page {
  const remembered = boot.conversations.find((c) => c.id === localStorage.getItem(LAST_CHAT_KEY));
  const firstDm = boot.conversations.find((c) => c.kind === "dm" && c.bot_id);
  const target = remembered ?? firstDm;
  return target ? { kind: "chat", conversationId: target.id } : { kind: "welcome" };
}

export function App(): JSX.Element {
  const [boot, setBoot] = useState<Bootstrap | null>(null);
  const [error, setError] = useState<string>("");
  const [page, setPage] = useState<Page>({ kind: "channels" });
  const [wsOn, setWsOn] = useState(false);
  const [pendingApprovals, setPendingApprovals] = useState(0);
  const [notifications, setNotifications] = useState<NotificationRow[]>([]);
  const [bellOpen, setBellOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [adminOpen, setAdminOpen] = useState(false);
  const [navOpen, setNavOpen] = useState(false);
  const [showHidden, setShowHidden] = useState(false);
  const [wizardDone, setWizardDone] = useState(() => localStorage.getItem("openbotWizardDone") === "1");
  const [loginError, setLoginError] = useState("");
  const [checkingToken, setCheckingToken] = useState(false);

  // 페이지가 바뀌면 모바일 내비 드로어를 닫는다 (모든 내비게이션이 setPage를 거침)
  useEffect(() => { setNavOpen(false); }, [page]);
  const unread = notifications.filter((n) => !n.read_at).length;

  const [needToken, setNeedToken] = useState(false);

  const refresh = useCallback(() => {
    api.bootstrap().then((b) => { setBoot(b); setError(""); setNeedToken(false); }).catch((e) => {
      if (e instanceof UnauthorizedError) { setNeedToken(true); setError(""); } else setError(String(e.message ?? e));
    });
    api.approvals("pending").then((r) => setPendingApprovals(r.length)).catch(() => undefined);
  }, []);

  const landed = useRef(false);
  useEffect(() => {
    if (!boot || landed.current) return;
    landed.current = true;
    setPage(landingPage(boot));
  }, [boot]);
  useEffect(() => {
    if (page.kind === "chat") localStorage.setItem(LAST_CHAT_KEY, page.conversationId);
  }, [page]);
  // The conversation that is open can stop existing — a channel deleted here or in another
  // window. Its view cannot stay: the app goes where it goes on opening. Judged when the list
  // arrives, not when the page changes: a conversation just made is opened before the list that
  // will contain it has loaded (measured: a new channel bounced back to the first bot).
  const [goneConversationId, setGoneConversationId] = useState("");
  useEffect(() => {
    if (page.kind !== "chat" || boot === null || boot.conversations.some((c) => c.id === page.conversationId)) return;
    setGoneConversationId(page.conversationId);
    setPage(landingPage(boot));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [boot]);

  const loadNotifications = useCallback(() => {
    api.notifications().then(setNotifications).catch(() => undefined);
  }, []);

  useEffect(() => {
    refresh();
    loadNotifications();
    const onKey = (e: KeyboardEvent): void => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setSearchOpen((v) => !v);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [refresh, loadNotifications]);

  // The live channel opens once the server has accepted this client. Opened earlier it is
  // refused on the token screen and retried every two seconds for as long as that screen is up.
  const accepted = boot !== null;
  const bootRef = useRef(boot);
  useEffect(() => { bootRef.current = boot; }, [boot]);
  useEffect(() => {
    if (!accepted) return;
    return subscribe((event) => {
      // hello also arrives on every reconnect: reload, because events were missed meanwhile
      if (event.type === "hello") { setWsOn(true); refresh(); }
      // A turn used to refetch the whole instance on every message and queue event — 5–6 bootstrap
      // round trips per answer (measured) — to learn the one thing that changes meanwhile: whether
      // this conversation still has a job. The job row travels with its own event.
      if (event.type === "queue.update") {
        setBoot((b) => (b ? { ...b, jobs: [event.job, ...b.jobs.filter((j) => j.id !== event.job.id)].slice(0, 20) } : b));
      }
      // a message can still bring news: a conversation opened from a channel while nobody watched
      if (event.type === "chat.message" && !bootRef.current?.conversations.some((c) => c.id === event.conversationId)) refresh();
      if (event.type === "approval.requested") setPendingApprovals((n) => n + 1);
      if (event.type === "approval.decided") setPendingApprovals((n) => Math.max(0, n - 1));
      if (event.type === "notification.new") loadNotifications();
      // names, routines and skill proposals change from the server's side; without this the
      // screen kept the old value until something else happened to reload it
      // a channel deleted in another window leaves the list (and its own view, see below)
      if (["conversation.renamed", "conversation.deleted", "routine.completed", "trigger.fired", "skill.proposed", "skill.approved", "skill.rejected"].includes(event.type)) refresh();
    });
  }, [accepted, refresh, loadNotifications]);

  // every chat needs the markdown/theme chunk; fetching it while idle means the first chat opens
  // fully formatted instead of re-rendering when the chunk arrives
  useEffect(() => prefetchOpenUI(), []);

  // Spotlight effect: track mouse position for card glow (must be before any conditional return)
  useEffect(() => {
    const onMouseMove = (e: MouseEvent): void => {
      const card = (e.target as HTMLElement).closest?.(".card, .template-card") as HTMLElement | null;
      if (card) {
        const rect = card.getBoundingClientRect();
        card.style.setProperty("--mx", `${e.clientX - rect.left}px`);
        card.style.setProperty("--my", `${e.clientY - rect.top}px`);
      }
    };
    document.addEventListener("mousemove", onMouseMove);
    return () => document.removeEventListener("mousemove", onMouseMove);
  }, []);

  const botFor = (conversationId: string) => {
    const conv = boot?.conversations.find((c) => c.id === conversationId);
    return boot?.bots.find((b) => b.id === conv?.bot_id) ?? null;
  };

  // Pinned first, hidden gone. Both had an endpoint and no effect here: a pin only drew a 📌
  // where the bot already was, and a hidden bot stayed in the list (visibleBots was never read).
  const dmConversations = (boot?.conversations ?? []).filter((c) => c.kind === "dm")
    .map((conv) => ({ conv, bot: botFor(conv.id) }))
    .sort((a, b) => (b.bot?.pinned ?? 0) - (a.bot?.pinned ?? 0));
  const shownBots = dmConversations.filter((x) => !x.bot?.hidden);
  const hiddenBots = dmConversations.flatMap((x) => (x.bot?.hidden ? [x.bot] : []));
  const channelConversations = (boot?.conversations ?? []).filter((c) => c.kind === "channel");

  if (needToken) {
    return (
      <div className="app error-screen">
        <div className="card" style={{ maxWidth: 380, margin: "0 auto", padding: 24, textAlign: "center" }}>
          <h2 style={{ margin: "0 0 6px" }}>🔐 OpenBot</h2>
          <p className="muted small" style={{ margin: "0 0 14px" }}>이 서버는 접근 토큰으로 보호되어 있습니다</p>
          <form onSubmit={async (e) => {
            e.preventDefault();
            const input = e.currentTarget.elements.namedItem("token") as HTMLInputElement;
            const value = input.value.trim();
            if (!value || checkingToken) return;
            setCheckingToken(true);
            setLoginError("");
            // check before saving: a wrong token used to reload into the same silent screen
            try {
              const res = await fetch("/api/bootstrap", { headers: { authorization: `Bearer ${value}` } });
              if (!res.ok) {
                setLoginError(res.status === 401 ? "토큰이 올바르지 않습니다. 다시 확인해 주세요." : `서버가 응답하지 않습니다 (HTTP ${res.status}).`);
                setCheckingToken(false);
                return;
              }
              localStorage.setItem("openbotToken", value);
              location.reload();
            } catch {
              setLoginError("서버에 연결할 수 없습니다. 서버가 실행 중인지 확인해 주세요.");
              setCheckingToken(false);
            }
          }}>
            <input name="token" type="password" placeholder="접근 토큰" autoFocus style={{ width: "100%", marginBottom: 10 }} />
            {loginError && <p className="small" role="alert" style={{ color: "#f87171", margin: "0 0 10px" }}>{loginError}</p>}
            <button className="btn primary" type="submit" disabled={checkingToken} style={{ width: "100%" }}>{checkingToken ? "확인 중…" : "들어가기"}</button>
          </form>
        </div>
      </div>
    );
  }
  if (error) {
    return (
      <div className="app error-screen">
        <p>서버에 연결할 수 없습니다: {error}</p>
        <p className="muted">서버 실행: pnpm dev:server (또는 pnpm start)</p>
      </div>
    );
  }
  if (!boot) return <div className="app error-screen muted">불러오는 중…</div>;

  return (
    <>
      <div className="aurora" />
      <div className="app">
      {boot.bots.length === 0 && !wizardDone && (
        <React.Suspense fallback={null}>
        <Wizard
          onDone={(conversationId) => { localStorage.setItem("openbotWizardDone", "1"); setWizardDone(true); refresh(); setPage({ kind: "chat", conversationId }); }}
          onSkip={() => { localStorage.setItem("openbotWizardDone", "1"); setWizardDone(true); setAdminOpen(true); setPage({ kind: "settings" }); }}
        />
        </React.Suspense>
      )}
      {searchOpen && (
        <React.Suspense fallback={null}>
        <SearchModal
          onClose={() => setSearchOpen(false)}
          onOpenChat={(id) => { setPage({ kind: "chat", conversationId: id }); setSearchOpen(false); }}
          onOpenBot={(botId) => {
            const dm = boot.conversations.find((c) => c.kind === "dm" && c.bot_id === botId);
            if (dm) { setPage({ kind: "chat", conversationId: dm.id }); setSearchOpen(false); }
          }}
          onOpenBoard={() => { setPage({ kind: "board" }); setSearchOpen(false); }}
        />
        </React.Suspense>
      )}
      <button className="nav-toggle" aria-label="메뉴" onClick={() => setNavOpen(true)}>☰</button>
      {navOpen && <div className="nav-backdrop" onClick={() => setNavOpen(false)} />}
      <aside className={`sidebar${navOpen ? " open" : ""}`}>
        <div className="brand">
          OpenBot <span className="brand-sub">그록봇 대체재</span>
          <span className={`ws-dot ${wsOn ? "on" : ""}`} title={wsOn ? "실시간 연결됨" : "연결 중"} />
          <button className={`icon-btn bell ${unread > 0 ? "on" : ""}`} title={`알림 ${unread}건`} onClick={() => setBellOpen(!bellOpen)}>
            🔔{unread > 0 && <span className="bell-badge">{unread}</span>}
          </button>
        </div>

        {bellOpen && (
          <div className="bell-panel">
            <div className="row" style={{ justifyContent: "space-between", padding: "6px 10px" }}>
              <strong className="small">알림</strong>
              <button className="btn small" onClick={async () => { await api.markNotificationsRead(); loadNotifications(); }}>모두 읽음</button>
            </div>
            {notifications.length === 0 && <div className="muted small" style={{ padding: 10 }}>알림이 없습니다</div>}
            {notifications.slice(0, 15).map((n) => (
              <div key={n.id} className={`bell-item ${n.read_at ? "" : "unread"}`}>
                <span className="badge">{n.kind}</span>
                <div className="small">{n.title}</div>
                {n.body && <div className="muted small">{n.body.slice(0, 80)}</div>}
                <div className="muted small">{new Date(n.created_at).toLocaleString()}</div>
              </div>
            ))}
          </div>
        )}

        <div className="side-section">
          <button className="side-item search-btn" onClick={() => setSearchOpen(true)}>
            <span className="side-emoji">🔍</span>
            <span className="side-name">검색</span>
            <span className="muted small">{/Mac|iPhone|iPad/.test(navigator.platform) ? "⌘K" : "Ctrl K"}</span>
          </button>
        </div>

        <div className="side-section">
          <div className="side-title">봇</div>
          {dmConversations.length === 0 && <div className="muted small">봇이 없습니다 — 아래에서 만들세요</div>}
          {shownBots.map(({ conv, bot }) => (
            <button
              key={conv.id}
              className={`side-item ${page.kind === "chat" && page.conversationId === conv.id ? "active" : ""}`}
              onClick={() => setPage({ kind: "chat", conversationId: conv.id })}
            >
              <span className="side-emoji">{bot?.emoji ?? "🤖"}</span>
              <span className="side-name">{bot?.name ?? "?"}</span>
              {bot?.pinned === 1 && <span title="고정됨">📌</span>}
              {bot?.status === "paused" && <span className="badge warn">일시정지</span>}
            </button>
          ))}
          <NewBotInline refresh={refresh} boot={boot} onOpenChat={(id) => setPage({ kind: "chat", conversationId: id })} />
          {/* a hidden bot keeps working; this is the only place to bring it back */}
          {hiddenBots.length > 0 && (
            <div className="hidden-bots">
              <button className={`side-item ${showHidden ? "open" : ""}`} aria-expanded={showHidden} onClick={() => setShowHidden((v) => !v)}>
                <span className="side-emoji">🙈</span>
                <span className="side-name muted">숨긴 봇 {hiddenBots.length}개</span>
                <span className="muted small">{showHidden ? "▴" : "▾"}</span>
              </button>
              {showHidden && hiddenBots.map((b) => (
                <div key={b.id} className="hidden-bot">
                  <span className="muted small" title={b.name}>{b.emoji} {b.name}</span>
                  <button className="btn small" onClick={() => void api.hideBot(b.id, false).then(refresh)}>표시</button>
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="side-section">
          <div className="side-title">채널</div>
          {channelConversations.map((conv) => (
            <button
              key={conv.id}
              className={`side-item ${page.kind === "chat" && page.conversationId === conv.id ? "active" : ""}`}
              onClick={() => setPage({ kind: "chat", conversationId: conv.id })}
            >
              <span className="side-emoji">#</span>
              <span className="side-name">{conv.title ?? "channel"}</span>
            </button>
          ))}
          <button
            className={`side-item ${page.kind === "channels" ? "active" : ""}`}
            onClick={() => setPage({ kind: "channels" })}
          >
            <span className="side-emoji">+</span>
            <span className="side-name muted">채널 만들기</span>
          </button>
        </div>

        <div className="side-section">
          <div className="side-title">작업</div>
          <button className={`side-item ${page.kind === "board" ? "active" : ""}`} onClick={() => setPage({ kind: "board" })}>
            <span className="side-emoji">📋</span>
            <span className="side-name">작업 보드</span>
          </button>
          <button className={`side-item ${page.kind === "dashboard" ? "active" : ""}`} onClick={() => setPage({ kind: "dashboard" })}>
            <span className="side-emoji">📊</span>
            <span className="side-name">대시보드</span>
          </button>
          <button className={`side-item ${page.kind === "inbox" ? "active" : ""}`} onClick={() => setPage({ kind: "inbox" })}>
            <span className="side-emoji">🔒</span>
            <span className="side-name">승인</span>
            {pendingApprovals > 0 && <span className="badge warn">{pendingApprovals}</span>}
          </button>
        </div>

        <div className="side-section">
          <button
            className={`side-group-toggle ${["computers","routines","sources","settings","audit","files"].includes(page.kind) ? "active" : ""}`}
            onClick={() => setAdminOpen(!adminOpen)}
          >
            <span className="side-emoji">⚙️</span>
            <span className="side-name">설정 · 관리</span>
            <span className="side-chevron">{adminOpen ? "▾" : "▸"}</span>
          </button>
          {adminOpen && (
            <div className="side-group-body">
              <button className={`side-item sub ${page.kind === "files" ? "active" : ""}`} onClick={() => setPage({ kind: "files" })}>
                <span className="side-emoji">📁</span>
                <span className="side-name">파일 · 지식</span>
              </button>
              <button className={`side-item sub ${page.kind === "computers" ? "active" : ""}`} onClick={() => setPage({ kind: "computers" })}>
                <span className="side-emoji">💻</span>
                <span className="side-name">컴퓨터</span>
              </button>
              <button className={`side-item sub ${page.kind === "routines" ? "active" : ""}`} onClick={() => setPage({ kind: "routines" })}>
                <span className="side-emoji">⏰</span>
                <span className="side-name">루틴</span>
              </button>
              <button className={`side-item sub ${page.kind === "sources" ? "active" : ""}`} onClick={() => setPage({ kind: "sources" })}>
                <span className="side-emoji">🔌</span>
                <span className="side-name">도구 연결</span>
              </button>
              <button className={`side-item sub ${page.kind === "settings" ? "active" : ""}`} onClick={() => setPage({ kind: "settings" })}>
                <span className="side-emoji">⚙️</span>
                <span className="side-name">설정</span>
              </button>
              <button className={`side-item sub ${page.kind === "audit" ? "active" : ""}`} onClick={() => setPage({ kind: "audit" })}>
                <span className="side-emoji">📜</span>
                <span className="side-name">감사 로그</span>
              </button>
            </div>
          )}
        </div>

        <div className="side-footer muted small" style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6, flexWrap: "wrap" }}>
          <span>{boot.bots.length} 봇 · {boot.skills.length} 스킬</span>
          <span style={{ display: "inline-flex", gap: 6 }}>
            <ThemeToggle />
            {authToken() && (
              <button className="btn small" title="저장된 접근 토큰을 지우고 로그인 화면으로" onClick={() => { localStorage.removeItem("openbotToken"); location.reload(); }}>로그아웃</button>
            )}
          </span>
        </div>
      </aside>

      <ErrorToast />
      <main className="main">
        <React.Suspense fallback={<div className="page muted">불러오는 중…</div>}>
        {page.kind === "chat" && goneConversationId !== page.conversationId && <ChatView key={page.conversationId} conversationId={page.conversationId} draft={page.draft} boot={boot} refresh={refresh} onOpenChat={(id) => setPage({ kind: "chat", conversationId: id })} onOpenSettings={() => { setAdminOpen(true); setPage({ kind: "settings" }); }} />}
        {page.kind === "channels" && <Channels boot={boot} refresh={refresh} onOpen={(id) => setPage({ kind: "chat", conversationId: id })} onMakeBot={() => setPage({ kind: "welcome" })} />}
        {page.kind === "board" && <Board boot={boot} refresh={refresh} onOpenChat={(id) => setPage({ kind: "chat", conversationId: id })} onMakeBot={() => setPage({ kind: "welcome" })} />}
        {page.kind === "welcome" && (
          <Welcome boot={boot} refresh={refresh} onOpenChat={(id) => setPage({ kind: "chat", conversationId: id })} onOpenSettings={() => { setAdminOpen(true); setPage({ kind: "settings" }); }} />
        )}
        {page.kind === "dashboard" && <Dashboard />}
        {page.kind === "files" && <Files boot={boot} onAskBot={(botId, draft) => { const dm = boot.conversations.find((c) => c.kind === "dm" && c.bot_id === botId); if (dm) setPage({ kind: "chat", conversationId: dm.id, draft }); }} />}
        {page.kind === "inbox" && <Inbox boot={boot} />}
        {page.kind === "computers" && <Computers boot={boot} refresh={refresh} />}
        {page.kind === "routines" && <Routines boot={boot} refresh={refresh} onMakeBot={() => setPage({ kind: "welcome" })} />}
        {page.kind === "sources" && <ToolSources boot={boot} refresh={refresh} />}
        {page.kind === "settings" && <Settings boot={boot} refresh={refresh} onMakeBot={() => setPage({ kind: "welcome" })} />}
        {page.kind === "audit" && <AuditLog boot={boot} onMakeBot={() => setPage({ kind: "welcome" })} />}
        </React.Suspense>
      </main>
      </div>
    </>
  );
}

function ThemeToggle(): JSX.Element {
  const [theme, setTheme] = useState<"dark" | "light">(() => {
    const saved = localStorage.getItem("openbotTheme");
    const initial = saved === "light" ? "light" : "dark";
    document.documentElement.dataset.theme = initial;
    return initial;
  });
  const toggle = (): void => {
    const next = theme === "dark" ? "light" : "dark";
    setTheme(next);
    document.documentElement.dataset.theme = next;
    localStorage.setItem("openbotTheme", next);
    window.dispatchEvent(new Event("openbot:theme"));
  };
  return (
    <button
      className="btn small"
      type="button"
      title={theme === "dark" ? "라이트 테마로 전환" : "다크 테마로 전환"}
      onClick={toggle}
    >
      {theme === "dark" ? "☀️ 라이트" : "🌙 다크"}
    </button>
  );
}

function NewBotInline({ refresh, boot, onOpenChat }: { refresh: () => void; boot: Bootstrap; onOpenChat: (id: string) => void }): JSX.Element {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [emoji, setEmoji] = useState("🤖");
  const [persona, setPersona] = useState("");
  const [providerId, setProviderId] = useState("");
  const [computerId, setComputerId] = useState("");
  const [tts, setTts] = useState("browser");
  const [busy, setBusy] = useState(false);

  const [templates, setTemplates] = useState<BotTemplate[]>([]);
  const defaultProvider = boot.providers.find((p) => p.is_default === 1);
  useEffect(() => { if (open) api.botTemplates().then(setTemplates).catch(() => setTemplates([])); }, [open]);

  if (!open) {
    return (
      <button className="side-item new-bot" onClick={() => setOpen(true)}>
        + 새 봇
      </button>
    );
  }
  return (
    <div className="new-bot-form">
      {templates.length > 0 && (
        <div style={{ marginBottom: 8 }}>
          <div className="muted small" style={{ marginBottom: 4 }}>템플릿에서 만들기</div>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
            {templates.map((t) => (
              <button key={t.id} className="btn small" title={t.description}
                onClick={async () => {
                  const r = await api.createFromTemplate(t.id).catch(() => null);
                  if (r) { setOpen(false); refresh(); onOpenChat(r.conversationId); }
                }}>
                {t.icon} {t.title}
              </button>
            ))}
          </div>
          <div className="muted small" style={{ margin: "6px 0" }}>— 또는 직접 만들기 —</div>
        </div>
      )}
      <input placeholder="이름" value={name} onChange={(e) => setName(e.target.value)} />
      <input placeholder="이모지" value={emoji} onChange={(e) => setEmoji(e.target.value)} className="emoji-input" />
      <textarea placeholder="성격/페르소나" value={persona} onChange={(e) => setPersona(e.target.value)} rows={2} />
      <select value={providerId} onChange={(e) => setProviderId(e.target.value)}>
        <option value="">{defaultProvider ? `모델: 기본 (${defaultProvider.name}) ★` : "모델: 없음 (mock)"}</option>{/* no provider means "use the default", which is only mock when none is set */}
        {boot.providers.map((p) => (
          <option key={p.id} value={p.id}>
            모델: {p.name} ({p.model}){p.is_default ? " ★" : ""}
          </option>
        ))}
      </select>
      <select value={computerId} onChange={(e) => setComputerId(e.target.value)}>
        <option value="">컴퓨터: 기본 (Team Computer)</option>
        {boot.computers.map((c) => (
          <option key={c.id} value={c.id}>
            컴퓨터: {c.name} ({c.kind})
          </option>
        ))}
      </select>
      <select value={tts} onChange={(e) => setTts(e.target.value)}>
        <option value="browser">음성: 브라우저 (키 불필요)</option>
        <option value="elevenlabs">음성: ElevenLabs</option>
        <option value="openai">음성: OpenAI</option>
        <option value="cartesia">음성: Cartesia</option>
        <option value="fish">음성: Fish Audio</option>
      </select>
      <div className="row">
        <button
          className="btn primary"
          disabled={!name.trim() || busy}
          onClick={async () => {
            setBusy(true);
            try {
              const made = await api.createBot({ name, emoji, persona, providerId: providerId || undefined, computerId: computerId || undefined, ttsProvider: tts });
              setName("");
              setPersona("");
              setOpen(false);
              refresh();
              onOpenChat(made.conversationId); // the next step, same as a template bot
            } finally {
              setBusy(false);
            }
          }}
        >
          만들기
        </button>
        <button className="btn" onClick={() => setOpen(false)}>
          취소
        </button>
      </div>
    </div>
  );
}

/**
 * Safety net for failed actions. Most buttons here are `onClick={async () => { await api.x() }}`
 * with no error branch, so when the server refused — an invalid cron, a broken model on
 * "테스트" — the promise rejection went unhandled and the button looked dead. Every such
 * rejection now surfaces as a message, without touching each handler. Buttons that handle
 * their own failure (try/catch) never reach this.
 */
function ErrorToast(): JSX.Element | null {
  const [message, setMessage] = useState<string | null>(null);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onRejection = (e: PromiseRejectionEvent): void => {
      // the token screen already says what is wrong; these repeat on every request there
      if (e.reason instanceof UnauthorizedError) return;
      setMessage(friendlyMessage(e.reason instanceof Error ? e.reason.message : String(e.reason ?? "")));
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => setMessage(null), 8000);
    };
    window.addEventListener("unhandledrejection", onRejection);
    return () => {
      window.removeEventListener("unhandledrejection", onRejection);
      if (timer) clearTimeout(timer);
    };
  }, []);

  if (!message) return null;
  return (
    <div className="toast error" role="alert">
      <span>⚠️ {message}</span>
      <button className="icon-btn" aria-label="알림 닫기" onClick={() => setMessage(null)}>×</button>
    </div>
  );
}
