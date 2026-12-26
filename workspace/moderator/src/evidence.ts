import type { MessageFact, MessagePart } from "./types.ts";

export const FEEDBACK_NOTES = 5;
export const FEEDBACK_CHARS = 512;
const DISMISSED = "The user dismissed this question";
const REJECTED = "The user rejected permission to use this specific tool call";
const USER_SHELL = "The following tool was executed by the user";

export function clip(text: string, limit: number): string {
  return text.length <= limit ? text : `${text.slice(0, limit)}\n[truncated]`;
}

export function toolLine(part: MessagePart, limit: number): string | null {
  if (part.type !== "tool" || typeof part.tool !== "string") return null;
  const state = part.state;
  const input = state?.input === undefined ? "" : clip(JSON.stringify(state.input), limit);
  const error = state?.error === undefined ? "" : ` error=${clip(state.error, limit)}`;
  return `${part.tool} status=${state?.status ?? "unknown"} input=${input} output=${clip(state?.output ?? "", limit)}${error}`;
}

function questionTexts(part: MessagePart): string[] {
  const questions = part.state?.input?.questions;
  if (!Array.isArray(questions)) return [];
  return questions.map((entry: unknown) => {
    const text = typeof entry === "object" && entry !== null ? (entry as { question?: unknown }).question : undefined;
    return typeof text === "string" ? text : "(question text missing)";
  });
}

function answerText(answer: unknown): string {
  return Array.isArray(answer) && answer.length > 0 ? answer.map(String).join(", ") : "(unanswered)";
}

/** Reports what the user decided through a tool prompt, or null when the user decided nothing. */
export function decisionLine(part: MessagePart, limit: number): string | null {
  if (part.type !== "tool" || typeof part.tool !== "string") return null;
  const state = part.state;
  const error = state?.error ?? "";
  if (part.tool === "question") {
    if (error.startsWith(DISMISSED)) return `User dismissed: ${questionTexts(part).join(" | ")}`;
    const answers = state?.metadata?.answers;
    if (state?.status !== "completed" || !Array.isArray(answers)) return null;
    return questionTexts(part).map((text, index) => `User answered "${text}": ${answerText(answers[index])}`).join(" | ");
  }
  if (!error.startsWith(REJECTED)) return null;
  const feedback = error.slice(REJECTED.length).replace(/^[.\s]+/, "");
  const call = `${part.tool} ${clip(JSON.stringify(state?.input ?? {}), limit)}`;
  return `User rejected permission: ${call}${feedback.length > 0 ? ` (${feedback})` : ""}`;
}

/** Describes the user content that is not plain text: files, subtasks and `!shell` runs. */
export function attachmentLines(message: MessageFact): string[] {
  const lines: string[] = [];
  for (const part of message.parts) {
    if (part.type === "file") lines.push(`[attached file: ${part.filename ?? part.mime ?? "unnamed"}]`);
    if (part.type === "subtask") lines.push(`[subtask: ${part.prompt ?? part.description ?? "no prompt"}]`);
    if (isUserShell(part)) lines.push("[the user ran a shell command]");
  }
  return lines;
}

function isUserShell(part: MessagePart): boolean {
  return part.type === "text" && part.synthetic === true && (part.text ?? "").startsWith(USER_SHELL);
}

/** Keeps the newest entries that fit and states how many older ones were left out. */
export function fitNewest(entries: readonly string[], limit: number): string[] {
  let start = entries.length;
  let used = 0;
  while (start > 0) {
    const size = (entries[start - 1] ?? "").length + 1;
    if (start < entries.length && used + size > limit) break;
    used += size;
    start -= 1;
  }
  const kept = entries.slice(start);
  return start === 0 ? kept : [`[${start} older omitted]`, ...kept];
}
