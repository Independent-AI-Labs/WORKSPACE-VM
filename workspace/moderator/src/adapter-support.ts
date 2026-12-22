import { appendDecision, auditRecord, sessionDirectory } from "./audit.ts";
import type { ContextRetryStatus } from "./classifier.ts";
import { alignmentRuling, statusLine } from "./prompt.ts";
import type { ToastBody } from "./toast-queue.ts";
import type { AgentMode, AlignmentTrace, ModerationEvent, ModerationState, ToastKind, TransitionResult, Verdict } from "./types.ts";

export function record(event: ModerationEvent, previous: ModerationState, result: TransitionResult, effectResults: unknown[]): Record<string, unknown> {
  const verdict = event.type === "VERDICT" ? event.verdict : null;
  const capture = event.type === "VERDICT" ? event.capture : null;
  const error = event.type === "EFFECT_ERROR" ? event.error : null;
  return auditRecord({
    sessionID: event.sessionID ?? "",
    assistantID: previous.inflightAssistantID,
    event: event.type,
    decision: decisionOf(result),
    reason: verdict?.reasonCode ?? decisionReason(result),
    previousPhase: result.transition.previousPhase,
    nextPhase: result.transition.nextPhase,
    ignored: result.ignored,
    verdict,
    capture,
    error,
    effects: result.effects,
    effectResults,
    previousState: previous,
    stateSnapshot: result.state,
  });
}

function decisionOf(result: TransitionResult): string {
  const effect = result.effects.find((entry) => entry.type === "WRITE_DECISION");
  return effect?.type === "WRITE_DECISION" ? effect.decisionType : "ignored-outside-phase";
}

function decisionReason(result: TransitionResult): string | null {
  const effect = result.effects.find((entry) => entry.type === "WRITE_DECISION");
  return effect?.type === "WRITE_DECISION" ? effect.reason ?? null : null;
}

export function messageID(response: unknown): string | null {
  if (typeof response !== "object" || response === null) return null;
  const data = (response as { data?: { info?: { id?: unknown } } }).data;
  return typeof data?.info?.id === "string" ? data.info.id : null;
}

export async function failClosed(sessionID: string, error: unknown): Promise<void> {
  const message = error instanceof Error ? error.message : String(error);
  await appendDecision(sessionDirectory(sessionID), {
    timestamp: new Date().toISOString(),
    schemaVersion: 1,
    sessionID,
    assistantID: null,
    event: "EFFECT_ERROR",
    decision: "moderation-error",
    reason: null,
    previousPhase: "ERROR",
    nextPhase: "ERROR",
    ignored: false,
    verdict: null,
    capture: null,
    error: message,
    effects: [],
    effectResults: [],
    previousState: null,
    stateSnapshot: null,
  });
}

export function contextRetryToast(status: ContextRetryStatus, maxAttempts: number): ToastBody {
  return {
    title: "Moderator: retrying",
    message: `Context limit exceeded; retrying with ${status.limit} tokens (attempt ${status.attempt}/${maxAttempts}).`,
    variant: "warning",
    duration: 4000,
  };
}

export function traceLine(
  verdict: Verdict | undefined,
  errorText: string | undefined,
  lineOverride: string | undefined,
  alignment: AlignmentTrace | undefined,
  agentMode: AgentMode,
  goalsText: string,
  todosText: string,
): string {
  if (lineOverride !== undefined) return lineOverride;
  if (errorText !== undefined) return `⚠️ Automated Moderation: ${errorText}`;
  if (alignment !== undefined) return alignmentRuling("show_user", "stall", alignment.feedback, alignment.selector, goalsText, todosText);
  if (verdict === undefined) throw new Error("moderator trace line requires a verdict");
  return statusLine(verdict, agentMode);
}

export function toast(kind: ToastKind, errorText: string | null): ToastBody {
  const table: Record<ToastKind, ToastBody> = {
    checking: { title: "Moderator", message: "Checking the completed response.", variant: "info", duration: 2000 },
    complete: { title: "Moderator: complete", message: "Work completion verified.", variant: "success", duration: 8000 },
    "awaiting-user": { title: "Moderator: awaiting user", message: "The agent needs the user's answer before it can continue.", variant: "warning", duration: 8000 },
    "user-stop": { title: "Moderator: stop", message: "Automation stood down.", variant: "info", duration: 8000 },
    "operator-handoff": { title: "Moderator: operator handoff", message: "The agent needs an operator action before it can continue.", variant: "warning", duration: 8000 },
    continuing: { title: "Moderator: continuing", message: "Prompting the agent to continue.", variant: "warning", duration: 8000 },
    aligning: { title: "Moderator: task alignment", message: "The no-progress limit was reached; checking task alignment.", variant: "warning", duration: 8000 },
    aligned: { title: "Moderator: task aligned", message: "Task Alignment guidance is ready.", variant: "info", duration: 8000 },
    error: { title: "Moderator failed", message: errorText ?? "Moderation failed.", variant: "error", duration: 12000 },
  };
  return table[kind];
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

export async function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error(message)), ms); }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
