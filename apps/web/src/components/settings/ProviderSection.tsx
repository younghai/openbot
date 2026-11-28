import { useEffect, useState } from "react";
import { api, friendlyMessage } from "../../api";
import type { Bootstrap, ModelPreset, PresetModel } from "../../types";

export function ProviderSection({ boot, refresh }: { boot: Bootstrap; refresh: () => void }): JSX.Element {
  const [name, setName] = useState("");
  const [kind, setKind] = useState<"openai-compatible" | "anthropic" | "mock">("openai-compatible");
  const [baseUrl, setBaseUrl] = useState("https://api.openai.com/v1");
  const [apiKey, setApiKey] = useState("");
  const [model, setModel] = useState("gpt-4o-mini");
  const [isDefault, setIsDefault] = useState(false);
  const [testResults, setTestResults] = useState<Record<string, string>>({});
  const [presets, setPresets] = useState<ModelPreset[]>([]);
  const [presetId, setPresetId] = useState("custom");
  const [presetModels, setPresetModels] = useState<PresetModel[]>([]);
  const [modelsNote, setModelsNote] = useState<string | null>(null);
  const [loadingModels, setLoadingModels] = useState(false);
  const [testing, setTesting] = useState<string | null>(null);

  useEffect(() => {
    api.listPresets().then(setPresets).catch(() => setPresets([]));
  }, []);

  const preset = presets.find((p) => p.id === presetId);

  const applyPreset = (id: string): void => {
    setPresetId(id);
    setPresetModels([]);
    setModelsNote(null);
    const p = presets.find((x) => x.id === id);
    if (!p) return;
    setKind(p.kind);
    if (p.baseUrl) setBaseUrl(p.baseUrl);
    if (!name.trim()) setName(id);
    if (p.requiresKey === false) setApiKey("");
  };

  const loadModels = async (): Promise<void> => {
    if (!preset?.discover) return;
    setLoadingModels(true);
    setModelsNote(null);
    try {
      const r = await api.listPresetModels(preset.id);
      if (r.ok && r.models && r.models.length > 0) {
        setPresetModels(r.models);
        // the server marks the one to preselect; models[0] was an embedding model on a machine with bge-m3
        setModel((r.models.find((m) => m.recommended) ?? r.models[0]).name);
      } else {
        setModelsNote(r.ok ? "설치된 모델이 없습니다. 먼저 모델을 pull/install하세요." : `연결 실패: ${r.error ?? "알 수 없음"}`);
      }
    } finally {
      setLoadingModels(false);
    }
  };

  return (
    <>
      <h2>모델 자격증명 (BYO)</h2>
      <p className="muted">OpenAI 호환(Groq, OpenRouter, Ollama 등) 또는 Anthropic 키를 직접 넣습니다. 키는 AES-256-GCM으로 암호화 저장되며 다시 표시되지 않습니다.</p>
      <div className="card">
        <div className="form-grid">
          <label>프리셋</label>
          <div className="row">
            <select value={presetId} onChange={(e) => applyPreset(e.target.value)}>
              <option value="custom">직접 입력</option>
              {presets.map((p) => (
                <option key={p.id} value={p.id}>{p.name}</option>
              ))}
            </select>
            {preset?.discover && (
              <button className="btn" disabled={loadingModels} onClick={loadModels}>
                {loadingModels ? "불러오는 중…" : "모델 목록 불러오기"}
              </button>
            )}
          </div>
          {preset && <div className="muted small" style={{ gridColumn: "2" }}>{preset.note}</div>}
          <label>이름</label>
          <input value={name} onChange={(e) => setName(e.target.value)} placeholder="openai-main" />
          <label>종류</label>
          <select value={kind} onChange={(e) => setKind(e.target.value as typeof kind)}>
            <option value="openai-compatible">OpenAI 호환</option>
            <option value="anthropic">Anthropic</option>
            <option value="mock">mock (키 불필요)</option>
          </select>
          <label>Base URL</label>
          <input value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} disabled={kind === "mock"} />
          <label>API 키</label>
          <input type="password" value={apiKey} onChange={(e) => setApiKey(e.target.value)} placeholder={preset && !preset.requiresKey ? "불필요 (로컬)" : "sk-…"} disabled={kind === "mock" || (preset !== undefined && !preset.requiresKey)} />
          <label>모델</label>
          {presetModels.length > 0 ? (
            <select value={model} onChange={(e) => setModel(e.target.value)}>
              {presetModels.map((m) => (
                <option key={m.name} value={m.name}>
                  {m.name}{m.capabilities?.includes("tools") ? " · tools" : ""}
                </option>
              ))}
            </select>
          ) : (
            <input value={model} onChange={(e) => setModel(e.target.value)} />
          )}
          {modelsNote && <div className="muted small" style={{ gridColumn: "2" }}>{modelsNote}</div>}
          <label>기본으로 사용</label>
          <input type="checkbox" checked={isDefault} onChange={(e) => setIsDefault(e.target.checked)} />
        </div>
        <button
          className="btn primary"
          disabled={!name.trim() || !model.trim()}
          onClick={async () => {
            await api.createProvider({ name, kind, baseUrl: kind === "mock" ? undefined : baseUrl, apiKey: apiKey || undefined, model, isDefault });
            // the form goes back to a clean "직접 입력": it kept the previous default tick, the
            // preset's base URL and its model, so the next provider silently inherited them
            setName("");
            setApiKey("");
            setPresetId("custom");
            setPresetModels([]);
            setIsDefault(false);
            setBaseUrl("https://api.openai.com/v1");
            setModel("gpt-4o-mini");
            refresh();
          }}
        >
          추가
        </button>
      </div>

      {boot.providers.map((p) => (
        <div key={p.id} className="card row">
          <div>
            <strong>{p.name}</strong> <span className="badge">{p.kind}</span> <code>{p.model}</code>{" "}
            {p.is_default === 1 && <span className="badge ok">기본 ★</span>}
            {p.hasKey && <span className="badge info">키 저장됨</span>}
            <div className="muted small">{p.base_url ?? "—"}</div>
            {testResults[p.id] && <div className="small test-result">{testResults[p.id]}</div>}
          </div>
          <div className="row">
            <button
              className="btn"
              disabled={testing !== null}
              onClick={async () => {
                // a local model answers in seconds: say that the click registered, and show the
                // reason when it does not (it used to throw on the 502 and show nothing at all)
                setTesting(p.id);
                setTestResults((s) => ({ ...s, [p.id]: "테스트 중…" }));
                try {
                  const r = await api.testProvider(p.id);
                  setTestResults((s) => ({ ...s, [p.id]: r.ok ? `응답: ${r.reply}` : `실패: ${friendlyMessage(r.error ?? "")}` }));
                } catch (e) {
                  setTestResults((s) => ({ ...s, [p.id]: `실패: ${friendlyMessage(e instanceof Error ? e.message : String(e))}` }));
                } finally {
                  setTesting(null);
                }
              }}
            >
              {testing === p.id ? "테스트 중…" : "테스트"}
            </button>
            {p.is_default !== 1 && (
              <button className="btn" onClick={async () => { await api.patchProvider(p.id, { isDefault: true }); refresh(); }}>
                기본으로
              </button>
            )}
            {p.is_default === 1 && boot.providers.length > 1 ? (
              // the server refuses this (every bot would lose its model and fall back to mock)
              <button className="btn danger" disabled title="기본 모델은 먼저 다른 모델을 '기본으로' 지정한 뒤 삭제할 수 있습니다">삭제</button>
            ) : (
              <button className="btn danger" onClick={async () => { await api.deleteProvider(p.id); refresh(); }}>
                삭제
              </button>
            )}
          </div>
        </div>
      ))}
    </>
  );
}
