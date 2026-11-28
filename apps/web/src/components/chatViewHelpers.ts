/**
 * What the chat view and its message rows share: the speech typings, the shape of a tool that is
 * running and of a failed job, and two readers of a message. Kept apart from the view so they can
 * be read without the six hundred lines that render them.
 */
import type { Message } from "../types";

/* --- minimal Web Speech typings (not in TS DOM lib) --- */
export interface SpeechRecognitionEventLike {
  resultIndex: number;
  results: { length: number; [i: number]: { isFinal: boolean; 0: { transcript: string } } };
}
export interface SpeechRecognitionLike {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onresult: ((e: SpeechRecognitionEventLike) => void) | null;
  onend: (() => void) | null;
  onerror: ((e: unknown) => void) | null;
  start: () => void;
  stop: () => void;
}
export type SpeechRecognitionCtor = new () => SpeechRecognitionLike;

export function getRecognition(): SpeechRecognitionCtor | null {
  const w = window as unknown as { SpeechRecognition?: SpeechRecognitionCtor; webkitSpeechRecognition?: SpeechRecognitionCtor };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

export interface LiveTool {
  tool: string;
  args?: Record<string, unknown>;
  result?: unknown;
}

/** Why a job stopped without an answer. Shown in the conversation until the next message. */
export interface JobFailure {
  text: string;
  cancelled: boolean;
  model: boolean;
}
export const MODEL_ERROR = /model provider|provider HTTP|does not support|ECONNREFUSED|fetch failed|ollama|timed out|HTTP (?:400|401|403|404|429|5\d\d)|\bmodel\b[^\n]*\b(?:not found|not exist|does not)/i;

/** What a tool was asked to do, in one line: the part of a call a person actually wants to check. */
export function toolSummary(name: string, args: Record<string, unknown> | undefined): string | null {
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

export type Automation = { label: string; detail: string };

/** A user-role row the platform sent itself (a routine, a task, a trigger), not something a person typed. */
export function automationOf(m: Message): Automation | null {
  const routine = /^\[routine: ([^\]]+)\][ \t]*([\s\S]*)$/.exec(m.content);
  if (routine) return { label: `⏰ 루틴「${routine[1]}」이 보낸 메시지`, detail: routine[2] };
  const task = /^\[TASK [^\]]+\][ \t]*([^\n]*)/.exec(m.content);
  if (task) return { label: `📋 작업 실행 지시 — ${task[1]}`, detail: m.content.replace(/^[^\n]*\n?/, "") };
  const trigger = /^\[trigger: ([^\]]+)\][ \t]*([\s\S]+)$/.exec(m.content);
  if (trigger) return { label: `⚡ 이벤트「${trigger[1]}」이 보낸 메시지`, detail: trigger[2] };
  return null;
}
