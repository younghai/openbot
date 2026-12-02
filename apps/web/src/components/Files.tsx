import React, { useEffect, useState } from "react";
import { api } from "../api";
import type { Bootstrap, Checkpoint, FileEntry } from "../types";
import { MessageText } from "./Markdown";

/** 파일 워크스페이스: 메모리(md)·컴퓨터 워크스페이스 브라우저/미리보기/편집 + 체크포인트 복원 + 데이터 파일 올리기. */
export function Files({ boot, onAskBot }: { boot: Bootstrap; onAskBot?: (botId: string, draft: string) => void }): JSX.Element {
  const [scope, setScope] = useState<"memory" | "workspace" | "knowledge">("memory");
  const [computerId, setComputerId] = useState("");
  const [dirPath, setDirPath] = useState("");
  const [entries, setEntries] = useState<FileEntry[]>([]);
  const [selected, setSelected] = useState<{ path: string; content?: string; image?: boolean; mtimeMs?: number } | null>(null);
  const [editBuffer, setEditBuffer] = useState<string>("");
  const [previewMd, setPreviewMd] = useState(false);
  const [saveConflict, setSaveConflict] = useState(false);
  const [note, setNote] = useState("");
  const [checkpoints, setCheckpoints] = useState<Checkpoint[]>([]);
  const [botId, setBotId] = useState("");
  const [knowledgeDocs, setKnowledgeDocs] = useState<{ source: string; chunks: number }[]>([]);
  const [knowledgeQuery, setKnowledgeQuery] = useState("");
  const [knowledgeResults, setKnowledgeResults] = useState<{ source: string; content: string; chunk_index: number }[]>([]);
  // what was just put in the workspace, so the page can say what to do with it; and the file that
  // is waiting for the person to say whether it may replace the one already there
  const [uploaded, setUploaded] = useState<{ name: string; path: string; size: number } | null>(null);
  const [wsBotId, setWsBotId] = useState("");
  const [conflict, setConflict] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);

  const fileScope = scope === "knowledge" ? "memory" : scope;
  // A private computer keeps a separate workspace per bot. Without a bot the server would show
  // "private-team", a folder no bot reads — a file put there was invisible to every bot.
  const privateComputer = scope === "workspace" && computerId !== "" && boot.computers.find((c) => c.id === computerId)?.kind === "private";
  const wsComputer = scope === "workspace" ? computerId || undefined : undefined;
  const wsBot = privateComputer ? wsBotId || boot.bots[0]?.id : undefined;

  const load = (): void => {
    if (scope === "knowledge") return;
    if (privateComputer && !wsBot) { setEntries([]); return; }
    api.files(fileScope, wsComputer, wsBot, dirPath)
      .then((r) => setEntries(r.entries))
      .catch((e) => { setEntries([]); setNote(String(e.message ?? e)); });
    api.checkpoints().then(setCheckpoints).catch(() => undefined);
  };

  useEffect(() => { load(); setSelected(null); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [scope, computerId, wsBotId, dirPath]);

  const loadKnowledge = (): void => {
    if (scope !== "knowledge" || !botId) return;
    api.knowledgeDocs(botId).then((r) => setKnowledgeDocs(r.documents)).catch(() => setKnowledgeDocs([]));
  };
  // through api.ts: a bare fetch carried no access token, so on a token-protected server the
  // search was refused (401) and the page simply showed no results
  const runKnowledgeSearch = (): void => {
    const q = knowledgeQuery.trim();
    if (q.length < 2) return;
    api.knowledgeSearch(botId, q).then((r) => setKnowledgeResults(r.results ?? [])).catch(() => setKnowledgeResults([]));
  };
  useEffect(() => { loadKnowledge(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [scope, botId]);

  const openFile = async (name: string): Promise<void> => {
    const p = dirPath ? `${dirPath}/${name}` : name;
    setSaveConflict(false);
    setPreviewMd(false);
    if (/\.(png|jpe?g|webp|gif)$/i.test(name)) {
      setSelected({ path: p, image: true });
      return;
    }
    try {
      const r = await api.fileContent(fileScope, p, wsComputer, wsBot);
      setSelected({ path: p, content: r.content, mtimeMs: r.mtimeMs });
      setEditBuffer(r.content);
    } catch (e) {
      setNote(`열기 실패: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const save = async (force = false): Promise<void> => {
    if (!selected) return;
    setSaveConflict(false);
    const r = await api
      .saveFile({
        scope: fileScope,
        path: selected.path,
        content: editBuffer,
        computerId: wsComputer,
        botId: wsBot,
        expectedMtimeMs: selected.mtimeMs,
        force,
      })
      .catch(() => null);
    if (r?.status === 409 || r?.conflict) {
      setSaveConflict(true);
      setNote("다른 곳에서 파일이 수정되어 저장을 멈췄습니다. 초안은 유지됩니다.");
      return;
    }
    if (r?.ok) {
      setSelected((prev) => (prev ? { ...prev, content: editBuffer, mtimeMs: r.mtimeMs ?? prev.mtimeMs } : prev));
      setNote("저장됨");
    } else {
      setNote(`저장 실패${r?.error ? `: ${r.error}` : ""}`);
    }
  };

  const upload = async (files: File[], overwrite = false): Promise<void> => {
    setBusy(true);
    setConflict(null);
    try {
      for (const file of files) {
        const r = await api.uploadFile(file, { scope: fileScope, computerId: wsComputer, botId: wsBot, path: dirPath || undefined, overwrite });
        if (r.status === 409) { setConflict(file); setNote(`"${file.name}"은(는) 이미 있습니다.`); return; }
        if (!r.body.ok || !r.body.path) { setNote(`"${file.name}" 올리기 실패: ${r.body.error ?? r.status}`); return; }
        setUploaded({ name: r.body.name ?? file.name, path: r.body.path, size: file.size });
      }
      setNote(files.length === 1 ? `"${files[0].name}" 올림` : `${files.length}개 파일 올림`);
    } catch (e) {
      setNote(`올리기 실패: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setBusy(false);
      load();
    }
  };

  const crumbs = (): string[] => (dirPath ? dirPath.split("/") : []);

  return (
    <div className="page">
      <h2>파일</h2>
      <p className="muted">봇의 Markdown 메모리와 컴퓨터 워크스페이스를 직접 열람·편집합니다. 위험 도구 실행 전 자동 스냅샷(체크포인트)도 여기서 복원합니다.</p>

      <div className="row files-tabs" style={{ gap: 8, marginBottom: 10 }}>
        <button className={`btn ${scope === "memory" ? "primary" : ""}`} onClick={() => { setScope("memory"); setDirPath(""); }}>🧠 메모리</button>
        <button className={`btn ${scope === "workspace" ? "primary" : ""}`} onClick={() => { setScope("workspace"); setDirPath(""); }}>💻 워크스페이스</button>
        <button className={`btn ${scope === "knowledge" ? "primary" : ""}`} onClick={() => { setScope("knowledge"); setDirPath(""); }}>📚 지식</button>
        {scope === "workspace" && (
          <select value={computerId} onChange={(e) => { setComputerId(e.target.value); setDirPath(""); }}>
            <option value="">기본 Team Computer</option>
            {boot.computers.map((c) => <option key={c.id} value={c.id}>{c.name} ({c.kind === "private" ? "개인" : "팀"})</option>)}
          </select>
        )}
        {privateComputer && (
          <select value={wsBotId || boot.bots[0]?.id || ""} onChange={(e) => { setWsBotId(e.target.value); setDirPath(""); }} title="개인 컴퓨터는 봇마다 작업 공간이 따로입니다">
            <option value="">봇 선택…</option>
            {boot.bots.map((b) => <option key={b.id} value={b.id}>{b.emoji} {b.name}의 작업 공간</option>)}
          </select>
        )}
        {scope === "knowledge" && (
          <select value={botId} onChange={(e) => setBotId(e.target.value)}>
            <option value="">봇 선택…</option>
            {boot.bots.map((b) => <option key={b.id} value={b.id}>{b.emoji} {b.name}</option>)}
          </select>
        )}
      </div>

      {scope === "knowledge" && botId && (
        <div className="card" style={{ marginBottom: 12 }}>
          <div className="row" style={{ gap: 8, marginBottom: 8 }}>
            <input placeholder="지식 검색…" value={knowledgeQuery} onChange={(e) => setKnowledgeQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") runKnowledgeSearch();
              }}
              style={{ flex: 1 }} />
            <button className="btn small" onClick={runKnowledgeSearch}>검색</button>
          </div>
          {knowledgeDocs.length === 0 && <p className="muted small">색인된 문서가 없습니다. 봇에게 knowledge.index 도구로 파일을 색인하라고 하세요.</p>}
          {knowledgeDocs.map((d) => (
            <div key={d.source} className="card row" style={{ padding: "6px 10px", marginBottom: 4 }}>
              <span className="small">📄 {d.source}</span>
              <span className="muted small">{d.chunks}청크</span>
              <button className="btn small danger" onClick={async () => {
                await api.deleteKnowledge(botId, d.source);
                loadKnowledge();
              }}>삭제</button>
            </div>
          ))}
          {knowledgeResults.length > 0 && (
            <div style={{ marginTop: 8 }}>
              <div className="muted small">검색 결과 ({knowledgeResults.length}개)</div>
              {knowledgeResults.map((r, i) => (
                <div key={i} className="card" style={{ padding: "8px 10px", marginBottom: 4, fontSize: 12 }}>
                  <span className="badge">{r.source}</span> #{r.chunk_index}
                  <div className="muted" style={{ marginTop: 2 }}>{r.content.slice(0, 200)}</div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {scope !== "knowledge" && (<div className="files-layout">
        <div className="files-list">
          <div className="row" style={{ justifyContent: "space-between", alignItems: "center", padding: "4px 6px", gap: 6 }}>
            <span className="muted small" style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              / {crumbs().join(" / ")}
              {dirPath && <button className="btn small" style={{ marginLeft: 8 }} onClick={() => setDirPath(crumbs().slice(0, -1).join("/"))}>↑ 상위</button>}
            </span>
            <label className={`btn small ${busy ? "disabled" : ""}`} style={{ flex: "none" }} title="CSV·Excel·JSON·이미지 등, 최대 25MB. 봇의 워크스페이스에 그대로 들어갑니다.">
              ⬆ 올리기
              <input type="file" multiple disabled={busy} style={{ display: "none" }}
                onChange={(e) => { const chosen = [...(e.target.files ?? [])]; e.target.value = ""; if (chosen.length) void upload(chosen); }} />
            </label>
          </div>
          {conflict && (
            <div className="card" style={{ padding: "8px 10px", margin: 6 }} role="alert">
              <div className="small">같은 이름의 파일이 이미 있습니다: <code>{conflict.name}</code></div>
              <div className="row" style={{ gap: 6, marginTop: 6 }}>
                <button className="btn small warn-btn" disabled={busy} onClick={() => void upload([conflict], true)}>덮어쓰기</button>
                <button className="btn small" onClick={() => { setConflict(null); setNote(""); }}>건너뛰기</button>
              </div>
            </div>
          )}
          {uploaded && onAskBot && boot.bots.length > 0 && (
            <div className="card next-step" style={{ padding: "10px 12px", margin: 6 }}>
              <div>
                <strong><code>{uploaded.path}</code>를 올렸습니다.</strong>
                <div className="muted small">봇의 워크스페이스에 들어갔습니다. 분석은 봇에게 시키세요 — 버튼을 누르면 질문이 미리 쓰여 있습니다.</div>
              </div>
              <div className="chips">
                {boot.bots.map((b) => (
                  <button key={b.id} className="chip" onClick={() => onAskBot(b.id, `워크스페이스의 ${uploaded.path} 파일을 열어 내용과 기초 통계를 알려줘.`)}>
                    {b.emoji} {b.name}에게 분석시키기 →
                  </button>
                ))}
              </div>
            </div>
          )}
          {entries.map((e) => (
            <button key={e.name} className="file-row" onClick={() => (e.type === "dir" ? setDirPath(dirPath ? `${dirPath}/${e.name}` : e.name) : void openFile(e.name))}>
              <span>{e.type === "dir" ? "📁" : /\.(md|txt)$/i.test(e.name) ? "📄" : /\.(png|jpe?g|webp|gif)$/i.test(e.name) ? "🖼" : "📄"}</span>
              <span className="file-name">{e.name}</span>
              <span className="muted small">{e.type === "file" ? `${Math.max(1, Math.round(e.size / 1024))}KB` : ""}</span>
            </button>
          ))}
          {entries.length === 0 && <div className="muted small" style={{ padding: 8 }}>아직 파일이 없습니다 — 위의 올리기로 CSV·Excel·이미지를 넣거나, 봇에게 만들어 달라고 하세요.</div>}
        </div>
        <div className="files-preview">
          {!selected && <div className="muted small">파일을 선택하면 여기에 표시됩니다</div>}
          {selected?.image && <img style={{ maxWidth: "100%", borderRadius: 8 }} src={api.fileContentUrl(scope, selected.path, wsComputer, wsBot)} alt={selected.path} />}
          {selected?.content !== undefined && (
            <>
              <div className="row" style={{ justifyContent: "space-between", alignItems: "center", marginBottom: 6 }}>
                <span className="muted small">{selected.path}</span>
                {/\.md$/i.test(selected.path) && (
                  <button className="btn small" onClick={() => setPreviewMd((v) => !v)}>
                    {previewMd ? "편집" : "마크다운 미리보기"}
                  </button>
                )}
              </div>
              {saveConflict && (
                <div className="card" role="alert" style={{ padding: "8px 10px", marginBottom: 8, borderColor: "var(--warn, #fbbf24)" }}>
                  <div className="small">파일을 연 뒤에 외부(또는 봇)에서 변경되었습니다.</div>
                  <div className="row" style={{ gap: 6, marginTop: 6 }}>
                    <button className="btn small" onClick={() => void openFile(selected.path.split("/").pop() ?? selected.path)}>최신 내용 불러오기</button>
                    <button className="btn small warn-btn" onClick={() => void save(true)}>내 초안으로 덮어쓰기</button>
                  </div>
                </div>
              )}
              {previewMd ? (
                <div className="card md" style={{ padding: 14, minHeight: 280 }}>
                  <MessageText text={editBuffer} />
                </div>
              ) : (
                <textarea className="file-editor" value={editBuffer} onChange={(e) => setEditBuffer(e.target.value)} rows={18} />
              )}
              <div className="row" style={{ gap: 8, marginTop: 6 }}>
                <button className="btn primary small" onClick={() => void save(false)}>저장</button>
              </div>
            </>
          )}
          {note && <p className="small feedback">{note}</p>}
        </div>
      </div>

      )}

      <h3>체크포인트 (최근 10개 워크스페이스 유지)</h3>
      {checkpoints.length === 0 && <p className="muted small">아직 스냅샷이 없습니다 — 승인된 터미널/파일 쓰기 실행 전 자동 생성됩니다.</p>}
      {checkpoints.slice(0, 12).map((cp) => (
        <div key={cp.id} className="card row">
          <div>
            <code>{cp.label}</code> <span className="badge">{Math.round(cp.bytes / 1024)}KB</span>
            <div className="muted small">{new Date(cp.created_at).toLocaleString()} · {cp.reason ?? ""}</div>
          </div>
          <div className="row">
            <button className="btn small warn-btn" onClick={async () => {
              if (!confirm("워크스페이스를 이 스냅샷 시점으로 되돌립니다. 이후 변경은 사라집니다. 계속?")) return;
              const r = await api.restoreCheckpoint(cp.id);
              setNote(r.ok ? "복원 완료" : `복원 실패: ${r.error}`);
              load();
            }}>복원</button>
            <button className="btn small danger" onClick={async () => { await api.deleteCheckpoint(cp.id); load(); }}>삭제</button>
          </div>
        </div>
      ))}
    </div>
  );
}
