import type { TeamPreview } from "./components/TeamSection";
import type { Approval, AuditRow, Bootstrap, BotTemplate, CatalogEntry, Checkpoint, FileEntry, InterruptedJobReview, Job, Memory, Message, ModelPreset, NotificationRow, PolicyPreset, PresetModel, Prompt, SearchResults, Stats, Task, TtsProvider, UsageCap } from "./types";

/** 저장된 접근 토큰 (서버 OPENBOT_AUTH_TOKEN 설정 시 필요) */
export function authToken(): string {
  return localStorage.getItem("openbotToken") ?? "";
}

function authHeaders(): Record<string, string> {
  const t = authToken();
  return t ? { authorization: `Bearer ${t}` } : {};
}

export class UnauthorizedError extends Error {}

/** A non-2xx API answer. `message` is already readable (see friendlyMessage). */
export class ApiError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = "ApiError";
  }
}

/**
 * Unwrap an error the server sent, so a person can read it where it surfaces.
 *
 * Bodies are nested two deep in practice: `{"ok":false,"error":"model provider HTTP 400:
 * {\"error\":{\"message\":\"... does not support chat\"}}"}`. Showing that raw told the
 * user nothing (measured: the provider "테스트" button printed the whole JSON). Keep
 * unwrapping `HTTP n: {json}` and taking error/detail/message until nothing more opens up.
 */
/**
 * What a request that never got an answer is called underneath. "fetch failed" — measured in the
 * UI gate: a bot pointed at an address nothing listens on showed exactly that — tells a user
 * nothing about what to fix. The first line that matches replaces the message.
 */
const UNANSWERED: [RegExp, string][] = [
  [/ECONNREFUSED/i, "모델 서버에 연결하지 못했습니다 — 그 주소에서 실행 중인지 확인하세요"],
  [/ENOTFOUND|getaddrinfo/i, "모델 서버 주소를 찾을 수 없습니다 — 주소를 확인하세요"],
  [/\bECONNRESET\b/i, "서버와의 연결이 중간에 끊겼습니다 — 잠시 후 다시 시도하세요"],
  [/\bCERT_|certificate|self[- ]signed/i, "서버 인증서를 신뢰할 수 없습니다"],
  [/\btimed out\b|\bETIMEDOUT\b|TimeoutError/i, "시간 내에 응답하지 못했습니다 — 서버가 느리거나 응답이 없습니다"],
  [/^fetch failed\b/i, "모델 서버에 연결하지 못했습니다 — 주소와 포트를 확인하세요"],
];

export function friendlyMessage(raw: string): string {
  let text = String(raw ?? "").trim();
  for (let depth = 0; depth < 4; depth++) {
    // the status can be wrapped ("model provider HTTP 404: {...}"), so it is not anchored; a
    // step may also land on a value that is itself a JSON object written as a string
    const afterStatus = /\bHTTP \d+: ([\s\S]*)$/.exec(text)?.[1].trim();
    const candidate = afterStatus ?? (text.startsWith("{") ? text : null);
    if (candidate === null) break;
    let body: unknown = null;
    try {
      body = JSON.parse(candidate);
    } catch {
      body = null;
    }
    if (!body || typeof body !== "object") {
      if (afterStatus !== undefined) text = afterStatus;
      break;
    }
    const record = body as Record<string, unknown>;
    const inner = record.error ?? record.detail ?? record.message;
    text = typeof inner === "string" ? inner : JSON.stringify(inner);
  }
  // what the server says when a bot has used its allowance — the number and where to change it
  const cap = /^spend cap exceeded: monthly (\d+) \/ (\d+) tokens$/.exec(text);
  if (cap) return `이 봇이 이번 달에 쓸 수 있는 토큰(${Number(cap[2]).toLocaleString()})을 다 썼습니다 (${Number(cap[1]).toLocaleString()}). 봇 편집의 "이번 달 토큰 상한"에서 올리거나 다음 달까지 기다리세요.`;
  // a message already written for people is left alone ("approval timed out (10분 무응답)")
  if (/[가-힣]/.test(text)) return text;
  return UNANSWERED.find(([pattern]) => pattern.test(text))?.[1] ?? (text || "요청에 실패했습니다");
}

async function req<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`/api${path}`, {
    ...init,
    headers: { "content-type": "application/json", ...authHeaders(), ...(init?.headers ?? {}) },
  });
  if (res.status === 401) throw new UnauthorizedError("접근 토큰이 필요합니다");
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    // "test" style endpoints report the outcome in the body ({ ok: false, error }) with a
    // 4xx/5xx status; hand that to the caller instead of throwing, so it can show the reason
    if (path.includes("/test")) {
      try {
        const body = JSON.parse(text) as T & { ok?: boolean };
        if (body && typeof body === "object" && "ok" in body) return body;
      } catch {
        /* not a structured body — fall through to the error */
      }
    }
    throw new ApiError(friendlyMessage(`HTTP ${res.status}: ${text.slice(0, 400)}`), res.status);
  }
  return (await res.json()) as T;
}

export const api = {
  bootstrap: () => req<Bootstrap>("/bootstrap"),

  createBot: (body: { name: string; emoji?: string; persona?: string; providerId?: string; computerId?: string; ttsProvider?: string }) =>
    req<{ id: string; conversationId: string }>("/bots", { method: "POST", body: JSON.stringify(body) }),
  patchBot: (id: string, body: Record<string, unknown>) =>
    req<{ ok: boolean }>(`/bots/${id}`, { method: "PATCH", body: JSON.stringify(body) }),
  deleteBot: (id: string) => req<{ ok: boolean }>(`/bots/${id}`, { method: "DELETE" }),
  memories: (botId: string) => req<Memory[]>(`/bots/${botId}/memories`),
  deleteMemory: (id: string) => req<{ ok: boolean }>(`/memories/${id}`, { method: "DELETE" }),

  createConversation: (body: { kind: "dm"; botId: string } | { kind: "channel"; title: string; botIds: string[] }) =>
    req<{ id: string }>("/conversations", { method: "POST", body: JSON.stringify(body) }),
  patchChannelMembers: (id: string, botIds: string[]) =>
    req<{ ok: boolean; members: number }>(`/conversations/${id}/members`, { method: "PATCH", body: JSON.stringify({ botIds }) }),
  patchConversation: (id: string, body: { title?: string | null; responderMode?: "all" | "lead" | "auto"; instructions?: string | null }) =>
    req<{ ok: boolean; error?: string }>(`/conversations/${id}`, { method: "PATCH", body: JSON.stringify(body) }),
  /** removes a channel; empties a direct conversation and keeps it */
  deleteConversation: (id: string) => req<{ ok: boolean; removed?: boolean }>(`/conversations/${id}`, { method: "DELETE" }),
  messages: (conversationId: string) => req<Message[]>(`/conversations/${conversationId}/messages`),
  sendMessage: (conversationId: string, content: string, attachments?: { path: string; name?: string; contentType?: string }[]) =>
    req<{ jobId: string }>(`/conversations/${conversationId}/messages`, { method: "POST", body: JSON.stringify({ content, attachments }) }),
  uploadAttachment: async (file: File): Promise<{ path: string; url: string; name: string; size: number; contentType: string }> => {
    const form = new FormData();
    form.append("file", file);
    const res = await fetch("/api/media/attachments", { method: "POST", body: form, headers: authHeaders() });
    const body = (await res.json().catch(() => ({}))) as { path?: string; error?: string };
    if (!res.ok || !body.path) throw new Error(body.error ?? `HTTP ${res.status}`);
    return body as { path: string; url: string; name: string; size: number; contentType: string };
  },
  /** overrides: the tools the person set by hand, above every preset */
  policyPresets: () => req<{ presets: PolicyPreset[]; current: string; overrides: { tool: string; mode: string }[] }>("/tool-policies/presets"),
  toolPolicies: () => req<{ tool: string; mode: string; explicit: number }[]>("/tool-policies"),
  /** mode null takes the decision back: the tool follows the preset again */
  setToolPolicy: (tool: string, mode: "allow" | "ask" | null) =>
    req<{ ok: boolean; tool: string; mode: string; explicit: number }>(`/tool-policies/${encodeURIComponent(tool)}`, { method: "PUT", body: JSON.stringify({ mode }) }),
  applyPolicyPreset: (id: string) => req<{ ok: boolean; applied?: string; error?: string }>(`/tool-policies/presets/${id}/apply`, { method: "POST" }),

  tasks: () => req<Task[]>("/tasks"),
  createTask: (body: { title: string; detail?: string; assigneeBotId?: string; dueAt?: number }) =>
    req<{ id: string }>("/tasks", { method: "POST", body: JSON.stringify(body) }),
  patchTask: (id: string, body: Record<string, unknown>) => req<{ ok: boolean }>(`/tasks/${id}`, { method: "PATCH", body: JSON.stringify(body) }),
  deleteTask: (id: string) => req<{ ok: boolean }>(`/tasks/${id}`, { method: "DELETE" }),
  runTask: (id: string) => req<{ jobId: string; conversationId: string }>(`/tasks/${id}/run`, { method: "POST" }),

  search: (q: string) => req<SearchResults>(`/search?q=${encodeURIComponent(q)}`),
  stats: () => req<Stats>("/stats"),
  notifications: (unread = false) => req<NotificationRow[]>(`/notifications${unread ? "?unread=1" : ""}`),
  markNotificationsRead: () => req<{ ok: boolean; marked: number }>("/notifications/read-all", { method: "POST" }),
  knowledgeDocs: (botId: string) => req<{ documents: { source: string; chunks: number }[] }>(`/knowledge?botId=${botId}`),
  knowledgeSearch: (botId: string, q: string) =>
    req<{ results: { source: string; content: string; chunk_index: number }[] }>(`/knowledge/search?botId=${encodeURIComponent(botId)}&q=${encodeURIComponent(q)}`),
  deleteKnowledge: (botId: string, source: string) => req<{ ok: boolean }>(`/knowledge/${encodeURIComponent(botId)}/${encodeURIComponent(source)}`, { method: "DELETE" }),
  browserRelease: (computerId: string, botId: string) =>
    req<{ ok: boolean }>(`/browser/release`, { method: "POST", body: JSON.stringify({ computerId, botId }) }),
  browserSecret: (approvalId: string, secret: string) =>
    req<{ ok: boolean; error?: string }>(`/browser/secret`, { method: "POST", body: JSON.stringify({ approvalId, secret }) }),
  indexKnowledge: (botId: string, path: string) => req<{ chunks: number }>("/knowledge/index", { method: "POST", body: JSON.stringify({ botId, path }) }),
  channelStatus: () => req<Record<string, boolean>>("/channel-status"),
  pullModel: (model: string) => req<{ ok: boolean; model?: string; error?: string }>("/presets/ollama/pull", { method: "POST", body: JSON.stringify({ model }) }),
  sendFeedback: (messageId: string, conversationId: string, botId: string | null, rating: "up" | "down") =>
    req<{ ok: boolean; rating?: "up" | "down" | null; removed?: boolean }>("/feedback", { method: "POST", body: JSON.stringify({ messageId, conversationId, botId, rating }) }),
  feedbackStats: () => req<{ up: number; down: number; satisfaction: number | null }>("/feedback/stats"),
  proposeSkill: (conversationId: string) =>
    req<{ ok: boolean; error?: string; proposal?: { id: string; name: string; description: string; content: string } }>("/skill-proposals", { method: "POST", body: JSON.stringify({ conversationId }) }),
  skillProposals: (status?: string) =>
    req<{ id: string; bot_id: string | null; name: string; description: string; content: string; status: string; reason: string | null; created_at: number }[]>(`/skill-proposals${status ? `?status=${status}` : ""}`),
  approveSkillProposal: (id: string) => req<{ ok: boolean; error?: string }>(`/skill-proposals/${id}/approve`, { method: "POST" }),
  rejectSkillProposal: (id: string) => req<{ ok: boolean; error?: string }>(`/skill-proposals/${id}/reject`, { method: "POST", body: JSON.stringify({}) }),
  prompts: () => req<Prompt[]>("/prompts"),
  createPrompt: (title: string, content: string) => req<{ id: string }>("/prompts", { method: "POST", body: JSON.stringify({ title, content }) }),
  deletePrompt: (id: string) => req<{ ok: boolean }>(`/prompts/${id}`, { method: "DELETE" }),
  pinBot: (id: string, pinned: boolean) => req<{ ok: boolean }>(`/bots/${id}/pin`, { method: "PATCH", body: JSON.stringify({ pinned }) }),
  hideBot: (id: string, hidden: boolean) => req<{ ok: boolean }>(`/bots/${id}/hide`, { method: "PATCH", body: JSON.stringify({ hidden }) }),
  botTemplates: () => req<BotTemplate[]>("/bot-templates"),
  createFromTemplate: (templateId: string, name?: string) =>
    req<{ id: string; conversationId: string; name: string; routines: number }>(`/bot-templates/${templateId}/create`, { method: "POST", body: JSON.stringify({ name }) }),
  /** The team as one Markdown file. Its status is checked: unread, a refused request came back as the file. */
  exportTeam: async (): Promise<string> => {
    const res = await fetch("/api/teams/export", { headers: authHeaders() });
    if (res.status === 401) throw new UnauthorizedError("접근 토큰이 필요합니다");
    if (!res.ok) throw new ApiError(friendlyMessage(`HTTP ${res.status}: ${(await res.text()).slice(0, 400)}`), res.status);
    return res.text();
  },
  /** dryRun describes the file and makes nothing; otherwise it imports and counts what it made. */
  importTeam: (markdown: string, dryRun = false) =>
    req<{ preview: TeamPreview; note: string } | { imported: { bots: number; channels: number; routines: number } }>("/teams/import", { method: "POST", body: JSON.stringify({ markdown, dryRun }) }),
  duplicateBot: (id: string) => req<{ id: string; name: string; conversationId: string }>(`/bots/${id}/duplicate`, { method: "POST" }),
  usageCaps: () => req<UsageCap[]>("/usage-caps"),
  putUsageCap: (botId: string, body: { dailyTokenCap?: number | null; monthlyTokenCap?: number | null; enabled?: boolean }) =>
    req<{ ok: boolean }>(`/usage-caps/${botId}`, { method: "PUT", body: JSON.stringify(body) }),
  backup: () => req<{ ok: boolean; file: string; bytes: number }>("/backup", { method: "POST" }),
  files: (scope: "memory" | "workspace", computerId?: string, botId?: string, path?: string) =>
    req<{ path: string; entries: FileEntry[] }>(`/files?scope=${scope}${computerId ? `&computerId=${computerId}` : ""}${botId ? `&botId=${botId}` : ""}${path ? `&path=${encodeURIComponent(path)}` : ""}`),
  fileContent: (scope: "memory" | "workspace", path: string, computerId?: string, botId?: string) =>
    req<{ path: string; content: string; mtimeMs?: number }>(`/files/content?scope=${scope}&path=${encodeURIComponent(path)}${computerId ? `&computerId=${computerId}` : ""}${botId ? `&botId=${botId}` : ""}`),
  fileContentUrl: (scope: "memory" | "workspace", path: string, computerId?: string, botId?: string) =>
    `/api/files/content?scope=${scope}&path=${encodeURIComponent(path)}${computerId ? `&computerId=${computerId}` : ""}${botId ? `&botId=${botId}` : ""}${authToken() ? `&token=${encodeURIComponent(authToken())}` : ""}`,
  saveFile: async (body: { scope: "memory" | "workspace"; path: string; content: string; computerId?: string; botId?: string; expectedMtimeMs?: number; force?: boolean }) => {
    const res = await fetch("/api/files/content", {
      method: "PUT",
      headers: { "content-type": "application/json", ...authHeaders() },
      body: JSON.stringify(body),
    });
    const data = (await res.json().catch(() => ({}))) as { ok?: boolean; conflict?: boolean; error?: string; path?: string; mtimeMs?: number; currentMtimeMs?: number };
    return { status: res.status, ...data };
  },
  /** Not through req(): the status is part of the answer (409 = a file of that name is already there). */
  uploadFile: async (file: File, opts: { scope: "memory" | "workspace"; computerId?: string; botId?: string; path?: string; overwrite?: boolean }) => {
    const form = new FormData();
    form.append("file", file, file.name);
    form.append("scope", opts.scope);
    if (opts.computerId) form.append("computerId", opts.computerId);
    if (opts.botId) form.append("botId", opts.botId);
    if (opts.path) form.append("path", opts.path);
    if (opts.overwrite) form.append("overwrite", "true");
    const res = await fetch("/api/files/upload", { method: "POST", body: form, headers: authHeaders() });
    const text = await res.text();
    let body: unknown = text;
    try {
      body = JSON.parse(text);
    } catch {
      /* keep raw */
    }
    return { status: res.status, body: body as { ok?: boolean; error?: string; exists?: boolean; name?: string; path?: string; size?: number } };
  },
  checkpoints: () => req<Checkpoint[]>("/checkpoints"),
  restoreCheckpoint: (id: string) => req<{ ok: boolean; error?: string }>(`/checkpoints/${id}/restore`, { method: "POST" }),
  deleteCheckpoint: (id: string) => req<{ ok: boolean }>(`/checkpoints/${id}`, { method: "DELETE" }),

  messagesBefore: (conversationId: string, before: number) =>
    req<Message[]>(`/conversations/${conversationId}/messages?before=${before}&limit=60`),

  jobs: () => req<Job[]>("/queue"),
  interruptedJobs: () => req<InterruptedJobReview[]>("/queue/interrupted"),
  cancelJob: (id: string) => req<{ ok: boolean }>(`/queue/${id}/cancel`, { method: "POST" }),
  retryJob: (id: string) => req<{ ok: boolean; retriedFrom: string; job: Job }>(`/queue/${id}/retry`, { method: "POST" }),
  dismissJob: (id: string) => req<{ ok: boolean }>(`/queue/${id}/dismiss`, { method: "POST" }),
  approvals: (status?: string, conversationId?: string) => {
    const q = new URLSearchParams();
    if (status) q.set("status", status);
    if (conversationId) q.set("conversationId", conversationId);
    const qs = q.toString();
    return req<Approval[]>(`/approvals${qs ? `?${qs}` : ""}`);
  },
  approveTool: (id: string, scope?: "once" | "conversation" | "always") =>
    req<{ ok: boolean; error?: string }>(`/approvals/${id}/approve`, { method: "POST", body: JSON.stringify({ scope: scope ?? "once" }) }),
  approvalAllows: () => req<{ scope: string; conversation_id: string; bot_id: string; tool: string; created_at: number }[]>("/approval-allows"),
  removeApprovalAllow: (scope: string, conversationId: string, botId: string, tool: string) =>
    req<{ ok: boolean }>(`/approval-allows?scope=${encodeURIComponent(scope)}&conversationId=${encodeURIComponent(conversationId)}&botId=${encodeURIComponent(botId)}&tool=${encodeURIComponent(tool)}`, { method: "DELETE" }),
  denyTool: (id: string) => req<{ ok: boolean; error?: string }>(`/approvals/${id}/deny`, { method: "POST" }),
  audit: (limit = 200, unattendedOnly = false) => req<AuditRow[]>(`/audit?limit=${limit}${unattendedOnly ? "&nobody=1" : ""}`),

  computerProviders: () => req<Record<string, { available: boolean; detail: string }>>("/computer-providers"),
  createComputer: (body: Record<string, unknown>) => req<{ id: string }>("/computers", { method: "POST", body: JSON.stringify(body) }),
  deleteComputer: (id: string) => req<{ ok: boolean }>(`/computers/${id}`, { method: "DELETE" }),
  testComputer: (id: string) => req<{ available: boolean; detail: string }>(`/computers/${id}/test`, { method: "POST" }),

  createProvider: (body: Record<string, unknown>) => req<{ id: string }>("/providers", { method: "POST", body: JSON.stringify(body) }),
  patchProvider: (id: string, body: Record<string, unknown>) => req<{ ok: boolean }>(`/providers/${id}`, { method: "PATCH", body: JSON.stringify(body) }),
  deleteProvider: (id: string) => req<{ ok: boolean }>(`/providers/${id}`, { method: "DELETE" }),
  testProvider: (id: string) =>
    req<{ ok: boolean; model?: string; reply?: string; error?: string }>(`/providers/${id}/test`, { method: "POST" }),
  listPresets: () => req<ModelPreset[]>("/presets"),
  listPresetModels: (id: string) =>
    req<{ ok: boolean; models?: PresetModel[]; error?: string }>(`/presets/${id}/models`),

  createToolSource: (body: Record<string, unknown>) =>
    req<{ id: string; status: string; detail: string | null; tools: string[] }>("/tool-sources", { method: "POST", body: JSON.stringify(body) }),
  refreshToolSource: (id: string) => req<{ ok: boolean; count?: number; tools?: string[]; error?: string }>(`/tool-sources/${id}/refresh`, { method: "POST" }),
  deleteToolSource: (id: string) => req<{ ok: boolean }>(`/tool-sources/${id}`, { method: "DELETE" }),
  toolCatalog: () => req<CatalogEntry[]>("/tool-catalog"),

  createRoutine: (body: { botId: string; cron: string; prompt: string; name?: string; mode?: "act" | "report"; goal?: string }) =>
    req<{ id: string }>("/routines", { method: "POST", body: JSON.stringify(body) }),
  patchRoutine: (id: string, body: Record<string, unknown>) => req<{ ok: boolean }>(`/routines/${id}`, { method: "PATCH", body: JSON.stringify(body) }),
  deleteRoutine: (id: string) => req<{ ok: boolean }>(`/routines/${id}`, { method: "DELETE" }),

  putCredential: (key: string, value: string) =>
    req<{ ok: boolean }>("/settings/credentials", { method: "PUT", body: JSON.stringify({ key, value }) }),

  /** TTS: returns server audio, or a signal to fall back to the browser speech synthesis. */
  tts: async (text: string, provider: TtsProvider): Promise<{ audio?: Blob; fallbackBrowser: boolean; error?: string }> => {
    const res = await fetch("/api/voice/tts", {
      method: "POST",
      headers: { "content-type": "application/json", ...authHeaders() },
      body: JSON.stringify({ text, provider }),
    });
    if (res.ok) return { audio: await res.blob(), fallbackBrowser: false };
    const body = (await res.json().catch(() => ({}))) as { error?: string; fallback?: string };
    return { fallbackBrowser: body.fallback === "browser", error: body.error ?? `HTTP ${res.status}` };
  },
};

export function mediaUrl(path: string): string {
  const clean = `/api/media/${path.replace(/^\/?api\/media\/?/, "")}`;
  // <img src>는 헤더를 못 실으므로 쿼리 파라미터 폴백 사용 (서버도 ?token= 허용)
  const t = authToken();
  return t ? `${clean}?token=${encodeURIComponent(t)}` : clean;
}
