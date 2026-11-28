import React, { useRef, useState } from "react";
import { api, friendlyMessage } from "../api";
import type { Bootstrap } from "../types";

interface ImportedBot { name: string; emoji: string }
export interface TeamPreview {
  name: string;
  bots: ImportedBot[];
  channels: { title: string; members: string[]; responderMode: string }[];
  routines: { name: string; cron: string; botName: string }[];
}
type Counts = { bots: number; channels: number; routines: number };

const HOW: Record<string, string> = { all: "모두 순서대로", lead: "첫 봇만", auto: "모델이 고름" };

/**
 * The team as one file: who the bots are, the channels and the routines. Both directions existed
 * as endpoints and nothing on screen called them, so moving a team to another OpenBot meant curl.
 * A look before the jump: the file is read and described first, and nothing is made until the
 * person says so.
 */
export function TeamSection({ boot, refresh }: { boot: Bootstrap; refresh: () => void }): JSX.Element {
  const [text, setText] = useState("");
  const [preview, setPreview] = useState<TeamPreview | null>(null);
  const [imported, setImported] = useState<Counts | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState("");
  const file = useRef<HTMLInputElement>(null);
  const known = new Set(boot.bots.map((b) => b.name));

  const save = async (): Promise<void> => {
    setBusy("save");
    setError("");
    try {
      const markdown = await api.exportTeam();
      const url = URL.createObjectURL(new Blob([markdown], { type: "text/markdown;charset=utf-8" }));
      const link = document.createElement("a");
      link.href = url;
      link.download = `openbot-team-${new Date().toISOString().slice(0, 10)}.md`;
      link.click();
      URL.revokeObjectURL(url);
    } catch (e) {
      setError(friendlyMessage(e instanceof Error ? e.message : String(e)));
    } finally {
      setBusy("");
    }
  };
  const look = async (): Promise<void> => {
    setBusy("look");
    setError("");
    setImported(null);
    try {
      const r = await api.importTeam(text.trim(), true);
      setPreview((r as { preview: TeamPreview }).preview);
    } catch (e) {
      setPreview(null);
      setError(friendlyMessage(e instanceof Error ? e.message : String(e)));
    } finally {
      setBusy("");
    }
  };
  const bring = async (): Promise<void> => {
    setBusy("bring");
    setError("");
    try {
      const r = await api.importTeam(text.trim(), false);
      setImported((r as { imported: Counts }).imported);
      setPreview(null);
      setText("");
      refresh();
    } catch (e) {
      setError(friendlyMessage(e instanceof Error ? e.message : String(e)));
    } finally {
      setBusy("");
    }
  };

  const already = preview?.bots.filter((b) => known.has(b.name)) ?? [];
  const channels = boot.conversations.filter((c) => c.kind === "channel").length;
  return (
    <>
      <h2>팀 내보내기·가져오기</h2>
      <p className="muted">
        이 서버의 봇(성격), 채널(멤버·누가 답할지·안내문), 루틴을 한 Markdown 파일로 옮깁니다. 다른 OpenBot에서 그 파일을 가져오면 됩니다.
        비밀 키와 자격증명은 파일에 들어가지 않고, 가져온 봇은 그 서버의 전체 도구 정책을 따릅니다.
      </p>
      <div className="card row" style={{ justifyContent: "space-between", flexWrap: "wrap", gap: 10 }}>
        <div>
          <strong>지금 이 서버</strong>
          <div className="muted small">봇 {boot.bots.length} · 채널 {channels} · 루틴 {boot.routines.length}</div>
        </div>
        <button className="btn primary" disabled={busy !== ""} onClick={() => void save()}>{busy === "save" ? "내보내는 중…" : "파일로 저장"}</button>
      </div>

      <div className="card" style={{ marginTop: 12 }}>
        <h3 style={{ marginTop: 0 }}>가져오기</h3>
        <p className="muted small">내보낸 파일(.md)의 내용을 붙여넣거나 파일을 고르세요. 먼저 어떤 봇·채널·루틴이 들어 있는지 보여 드립니다.</p>
        <textarea rows={6} value={text} placeholder="## 🤖 🛡 수호 … (파일 내용)" onChange={(e) => { setText(e.target.value); setPreview(null); setImported(null); }} />
        <div className="row" style={{ flexWrap: "wrap", gap: 8, marginTop: 8 }}>
          <button className="btn" onClick={() => file.current?.click()}>파일 고르기…</button>
          <input ref={file} type="file" accept=".md,.markdown,.txt" style={{ display: "none" }}
            onChange={async (e) => { const chosen = e.target.files?.[0]; if (!chosen) return; setText(await chosen.text()); setPreview(null); setImported(null); e.target.value = ""; }} />
          <button className="btn" disabled={busy !== "" || text.trim().length < 10} onClick={() => void look()}>{busy === "look" ? "읽는 중…" : "미리 보기"}</button>
          <button className="btn primary" disabled={busy !== "" || !preview} onClick={() => void bring()}>{busy === "bring" ? "가져오는 중…" : "가져오기"}</button>
        </div>
        {preview && (
          <div className="card" style={{ marginTop: 10, marginBottom: 0 }} role="status">
            <strong>{preview.name}</strong>
            <ul className="small" style={{ margin: "6px 0 0", paddingLeft: 18 }}>
              <li>봇 {preview.bots.length}개: {preview.bots.map((b) => `${b.emoji} ${b.name}`).join(", ") || "—"}</li>
              <li>채널 {preview.channels.length}개: {preview.channels.map((c) => `#${c.title} (${c.members.join(" → ")}; ${HOW[c.responderMode] ?? c.responderMode})`).join(", ") || "—"}</li>
              <li>루틴 {preview.routines.length}개: {preview.routines.map((r) => `${r.name} (${r.botName})`).join(", ") || "—"}</li>
            </ul>
            {already.length > 0 && (
              <p className="small" role="alert" style={{ color: "#f87171", marginBottom: 0 }}>
                같은 이름의 봇이 이미 있습니다: {already.map((b) => b.name).join(", ")} — 가져오면 같은 이름이 하나 더 생깁니다.
              </p>
            )}
          </div>
        )}
        {imported && (
          <p className="small" role="status" style={{ marginBottom: 0 }}>
            가져왔습니다: 봇 {imported.bots}개 · 채널 {imported.channels}개 · 루틴 {imported.routines}개. 왼쪽 봇 목록에 바로 나타납니다.
          </p>
        )}
        {error && <p className="small" role="alert" style={{ color: "#f87171", marginBottom: 0 }}>{error}</p>}
      </div>
    </>
  );
}
