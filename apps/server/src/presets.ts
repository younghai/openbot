/**
 * Model provider presets — data, not code paths. The Settings UI reads this
 * list through GET /api/presets and prefills the provider form; adding a new
 * local runtime (LM Studio, vLLM, llama.cpp …) means one more entry here.
 */

export interface ModelPreset {
  id: string;
  name: string;
  kind: "openai-compatible" | "anthropic" | "mock";
  baseUrl: string | null;
  requiresKey: boolean;
  /** how installed models can be listed; null = manual model input only */
  discover: "ollama-tags" | null;
  note: string;
}

export const MODEL_PRESETS: ModelPreset[] = [
  {
    id: "ollama",
    name: "Ollama (로컬)",
    kind: "openai-compatible",
    baseUrl: "http://localhost:11434/v1",
    requiresKey: false,
    discover: "ollama-tags",
    note: "이 머신의 Ollama 데몬을 모델로 씁니다. 키 불필요.",
  },
  {
    id: "lmstudio",
    name: "LM Studio (로컬)",
    kind: "openai-compatible",
    baseUrl: "http://localhost:1234/v1",
    requiresKey: false,
    discover: null,
    note: "LM Studio의 로컬 서버(OpenAI 호환). 키 불필요.",
  },
];

export interface PresetModel {
  name: string;
  capabilities?: string[];
  /** set on the one model a chat picker should preselect (see rankChatModels) */
  recommended?: boolean;
}

/**
 * Which discovered models may be picked for chat, and which one to preselect.
 *
 * Measured 2026-11: an install that also has an embedding model (bge-m3 for hybrid
 * search) listed it first alphabetically, and every picker defaulted to models[0] —
 * so first run created a default provider on an embedding-only model and the first
 * message failed with "does not support chat". Models known not to chat are dropped;
 * among the rest a tool-calling model wins, else any chat model, else (capabilities
 * unknown) the first as a last resort.
 */
export function rankChatModels(models: PresetModel[]): PresetModel[] {
  const canChat = (m: PresetModel): boolean => !m.capabilities?.length || m.capabilities.includes("completion");
  const score = (m: PresetModel): number => (m.capabilities?.includes("tools") ? 2 : 0) + (m.capabilities?.includes("completion") ? 1 : 0);
  const ranked = models.filter(canChat).map((m, i) => ({ m, i, s: score(m) }));
  ranked.sort((a, b) => b.s - a.s || a.i - b.i);
  return ranked.map(({ m }, i) => (i === 0 ? { ...m, recommended: true } : m));
}

export async function presetModels(presetId: string): Promise<PresetModel[]> {
  const preset = MODEL_PRESETS.find((p) => p.id === presetId);
  if (!preset) throw new Error(`unknown preset '${presetId}'`);
  if (preset.discover !== "ollama-tags") return [];
  const base = (preset.baseUrl ?? "http://localhost:11434/v1").replace(/\/v1\/?$/, "");
  const res = await fetch(`${base}/api/tags`, { signal: AbortSignal.timeout(5000) });
  if (!res.ok) throw new Error(`ollama /api/tags HTTP ${res.status}`);
  const json = (await res.json()) as { models?: { name: string; details?: { capabilities?: string[] } }[] };
  // /api/tags omits capabilities on current Ollama builds (measured: undefined for every
  // model) — /api/show has them. One call per model, in parallel; a failed call leaves
  // that model's capabilities unknown rather than hiding the model.
  const models = await Promise.all(
    (json.models ?? []).map(async (m): Promise<PresetModel> => {
      let capabilities = m.details?.capabilities;
      if (!capabilities?.length) {
        try {
          const show = await fetch(`${base}/api/show`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ model: m.name }),
            signal: AbortSignal.timeout(5000),
          });
          if (show.ok) capabilities = ((await show.json()) as { capabilities?: string[] }).capabilities;
        } catch {
          /* capabilities stay unknown */
        }
      }
      return { name: m.name, capabilities };
    }),
  );
  return rankChatModels(models);
}
