import React, { useState } from "react";
import { api, mediaUrl } from "../api";
import type { Approval, Bootstrap, Message } from "../types";
import { MessageText } from "./Markdown";
import type { UiActionEvent } from "./GenUICard";
import { toolSummary, automationOf } from "./chatViewHelpers";

/**
 * How one message is drawn: the answer with its markdown, the tool cards under it, the thumbs,
 * and the box that asks for a secret. These take a message and a callback and own nothing of the
 * conversation — that is the view's.
 */
/**
 * A GenUI card is drawn only when the model calls ui.render, yet importing its library up front
 * carried the whole thing into the first load of every page: 550 kB (gzip) of syntax highlighter
 * languages, icons and math typesetting on top of 35 kB of app code (measured by building with
 * one chunk per package). It loads with the first card now.
 */
const GenUICard = React.lazy(() => import("./GenUICard").then((m) => ({ default: m.GenUICard })));

/** The approval card for one secret field: the value goes to the page's input, never to the model. */
export function SecretApproval({ approval, onDone }: { approval: Approval; onDone: () => void }): JSX.Element {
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
  const [savedPath, setSavedPath] = useState("");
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
  const saveAsDoc = async (): Promise<void> => {
    const firstLine = m.content.split("\n").find((l) => l.trim())?.replace(/^#+\s*/, "").slice(0, 32) ?? "note";
    const slug = firstLine.toLowerCase().replace(/[^a-z0-9가-힣]+/g, "-").replace(/^-|-$/g, "") || "note";
    const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-");
    const docPath = `notes/${stamp}-${slug}.md`;
    const r = await api.saveFile({ scope: "workspace", path: docPath, content: m.content }).catch(() => null);
    setSavedPath(r?.ok ? docPath : "저장 실패");
  };
  return (
    <div className="feedback-row">
      <button className="icon-btn feedback" title="이 답변을 워크스페이스 문서로 저장" onClick={() => void saveAsDoc()}>📄</button>
      {savedPath && <span className="muted small" style={{ marginRight: 6 }}>{savedPath.startsWith("notes/") ? `저장됨: ${savedPath}` : savedPath}</span>}
      <button className={`icon-btn feedback ${mine === "up" ? "on" : ""}`} title="좋아요" aria-pressed={mine === "up"} onClick={() => void rate("up")}>👍</button>
      <button className={`icon-btn feedback ${mine === "down" ? "on" : ""}`} title="별로예요" aria-pressed={mine === "down"} onClick={() => void rate("down")}>👎</button>
    </div>
  );
}

export function MessageRow({ m, bots, onAction }: { m: Message; bots: Bootstrap["bots"]; onAction?: (event: UiActionEvent) => void }): JSX.Element | null {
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

export function ToolCard({ name, args, result, pending, onAction }: { name: string; args?: Record<string, unknown>; result?: unknown; pending?: boolean; onAction?: (event: UiActionEvent) => void }): JSX.Element {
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
