import { useEffect, useState } from "react";
import { api } from "../../api";
import type { Prompt } from "../../types";

// ---------------------------------------------------------------- prompt library (P1-C)

export function PromptLibrarySection({ refresh }: { refresh: () => void }): JSX.Element {
  const [prompts, setPrompts] = useState<Prompt[]>([]);
  const [title, setTitle] = useState("");
  const [content, setContent] = useState("");

  const load = () => api.prompts().then(setPrompts).catch(() => setPrompts([]));
  useEffect(() => { load(); }, []);

  return (
    <>
      <h2>프롬프트 라이브러리</h2>
      <p className="muted">자주 쓰는 프롬프트를 저장하고 채팅에서 / 로 빠르게 꺼냅니다.</p>
      <div className="card">
        <div className="form-grid">
          <label>제목</label>
          <input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="예: 코드 리뷰 요청" />
          <label>내용</label>
          <textarea rows={3} value={content} onChange={(e) => setContent(e.target.value)} placeholder="프롬프트 내용" />
        </div>
        <button
          className="btn primary small"
          disabled={!title.trim() || !content.trim()}
          onClick={async () => {
            await api.createPrompt(title.trim(), content.trim());
            setTitle(""); setContent(""); load();
          }}
        >
          저장
        </button>
      </div>
      {prompts.map((p) => (
        <div key={p.id} className="card row">
          <div>
            <strong>{p.title}</strong>
            <div className="muted small">{p.content.slice(0, 80)}…</div>
          </div>
          <button className="btn small danger" onClick={async () => { await api.deletePrompt(p.id); load(); }}>삭제</button>
        </div>
      ))}
    </>
  );
}
