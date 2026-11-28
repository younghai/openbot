import { useState } from "react";
import { api } from "../../api";

// ---------------------------------------------------------------- model pull (P0-A)

export function ModelPullSection({ refresh }: { refresh: () => void }): JSX.Element {
  const [modelName, setModelName] = useState("");
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState("");

  return (
    <>
      <h2>모델 받기 (Ollama)</h2>
      <p className="muted">Ollama 모델을 다운로드합니다. 예: qwen2.5:14b, qwen3.5:4b, llama3.2:3b</p>
      <div className="card">
        <div className="row" style={{ flexWrap: "wrap", gap: 8 }}>
          <input
            style={{ flex: "1 1 200px" }}
            placeholder="모델 이름 (예: qwen2.5:14b)"
            value={modelName}
            onChange={(e) => setModelName(e.target.value)}
            onKeyDown={async (e) => {
              if (e.key === "Enter" && modelName.trim() && !busy) {
                setBusy(true); setNote("다운로드 중… (큰 모델은 몇 분 걸릴 수 있습니다)");
                try {
                  const r = await api.pullModel(modelName.trim());
                  setNote(r.ok ? `✅ ${modelName.trim()} 다운로드 완료` : `실패: ${r.error}`);
                  if (r.ok) { setModelName(""); refresh(); }
                } catch (err) {
                  setNote(`실패: ${err instanceof Error ? err.message : String(err)}`);
                } finally { setBusy(false); }
              }
            }}
          />
          <button
            className="btn primary"
            disabled={!modelName.trim() || busy}
            onClick={async () => {
              setBusy(true); setNote("다운로드 중… (큰 모델은 몇 분 걸릴 수 있습니다)");
              try {
                const r = await api.pullModel(modelName.trim());
                setNote(r.ok ? `✅ ${modelName.trim()} 다운로드 완료` : `실패: ${r.error}`);
                if (r.ok) { setModelName(""); refresh(); }
              } catch (err) {
                setNote(`실패: ${err instanceof Error ? err.message : String(err)}`);
              } finally { setBusy(false); }
            }}
          >
            {busy ? "받는 중…" : "다운로드"}
          </button>
        </div>
        {note && <p className="small" style={{ color: note.startsWith("✅") ? "var(--success)" : "var(--muted)" }}>{note}</p>}
      </div>
    </>
  );
}
