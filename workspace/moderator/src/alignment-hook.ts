import { appendDecision, sessionDirectory } from "./audit.ts";
import type { ModeratorClient } from "./adapter.ts";
import { runAlignment, type AlignmentOutcome } from "./alignment.ts";
import { traceAlignment } from "./alignment-delivery.ts";
import { newestModeratedAssistant, newestRealUser, selectWindow } from "./context.ts";
import { caseExtras } from "./context-build.ts";
import type { GenerateToolsFn } from "./generate.ts";
import { DEFAULT_GOALS_ROOT, formatGoals } from "./goals.ts";
import type { ModelSelector } from "./model-select.ts";
import { DEFAULT_MODERATOR_CONFIG, type ModeratorConfig } from "./moderator-config.ts";
import { formatTodoTransitions, TODO_STATUS_NOT_APPLIED_LABEL, todoKey } from "./prompt.ts";
import { loadSessionTurn } from "./session-data.ts";
import type { TodoFact } from "./types.ts";

export function parseProposedTodos(value: unknown): TodoFact[] {
  if (!Array.isArray(value)) throw new Error("todos must be an array");
  return value.map((item, index) => {
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      throw new Error(`todo at index ${index} must be an object`);
    }
    const record = item as Record<string, unknown>;
    if (typeof record.content !== "string") throw new Error(`todo at index ${index} requires string content`);
    if (typeof record.status !== "string" || record.status.length === 0) {
      throw new Error(`todo at index ${index} requires a non-empty string status`);
    }
    if (record.priority !== undefined && typeof record.priority !== "string") {
      throw new Error(`todo at index ${index} priority must be a string`);
    }
    return {
      content: record.content,
      status: record.status,
      ...(typeof record.priority === "string" ? { priority: record.priority } : {}),
    };
  });
}

export function allChangesMoveToInProgress(current: readonly TodoFact[], proposed: readonly TodoFact[]): boolean {
  if (current.length === 0 || current.length !== proposed.length) return false;
  let changed = false;
  for (let index = 0; index < current.length; index += 1) {
    const before = current[index];
    const after = proposed[index];
    if (todoKey(before) !== todoKey(after)) return false;
    if ((before.priority ?? "") !== (after.priority ?? "")) return false;
    if (before.status === after.status) continue;
    if (after.status !== "in_progress") return false;
    changed = true;
  }
  return changed;
}

export interface TodoWriteGuardInput {
  client: ModeratorClient;
  sessionID: string;
  args: Record<string, unknown>;
  selectors: readonly ModelSelector[];
  generateTools?: GenerateToolsFn;
  goalsRoot?: string;
  fetchImpl?: typeof fetch;
  config?: ModeratorConfig;
}

export async function validateTodoWrite(input: TodoWriteGuardInput): Promise<AlignmentOutcome> {
  const config = input.config ?? DEFAULT_MODERATOR_CONFIG;
  const proposedTodos = parseProposedTodos(input.args.todos);
  const { messages, todos, goals, directory, identity, scope } = await loadSessionTurn(
    input.client,
    input.sessionID,
    input.goalsRoot ?? DEFAULT_GOALS_ROOT,
    config.limits.goalBytes,
  );
  const goalsText = formatGoals(goals);
  const appliedText = formatTodoTransitions(todos, proposedTodos);
  const notAppliedText = formatTodoTransitions(todos, proposedTodos, TODO_STATUS_NOT_APPLIED_LABEL);
  if (allChangesMoveToInProgress(todos, proposedTodos)) {
    const feedback = "Deterministic pass: all tracked task changes move tasks to in_progress.";
    const outcome: AlignmentOutcome = {
      action: "allow",
      feedback,
      selector: "deterministic",
      attempts: 0,
      failures: [],
    };
    await traceAlignment(input.client, input.sessionID, identity, "allow", "todowrite", feedback, outcome.selector, goalsText, appliedText);
    await recordTodoDecision(input.sessionID, outcome);
    return outcome;
  }
  const assistant = newestModeratedAssistant(messages);
  const assistantIndex = assistant === undefined
    ? -1
    : messages.findIndex((message) => message.info.id === assistant.info.id);
  const latestUser = newestRealUser(messages);
  const latestUserIndex = latestUser === undefined
    ? -1
    : messages.findIndex((message) => message.info.id === latestUser.info.id);
  const promptAnchor = latestUserIndex > assistantIndex ? latestUser : undefined;
  const selected = selectWindow(assistant, messages, config, promptAnchor);
  let outcome: AlignmentOutcome;
  try {
    outcome = await runAlignment(input.selectors, {
      parentSessionID: input.sessionID,
      directory,
      trigger: "todowrite",
      todos,
      goals,
      previousResponse: selected.response,
      userMessages: selected.prompts,
      toolActivity: selected.toolActivity,
      agentMode: assistant?.info.mode === "answer" || assistant?.info.agent === "answer" ? "answer" : "build",
      extras: caseExtras(selected, assistant, scope),
      proposedTodos,
    }, input.generateTools, undefined, input.fetchImpl, config);
    if (outcome.action !== "allow" && outcome.action !== "block") {
      throw new Error(outcome.error ?? "moderator alignment returned no todowrite action");
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await traceAlignment(input.client, input.sessionID, identity, "error", "todowrite", `Task Alignment failed; todowrite blocked.\n\n${message}`, "unknown", goalsText, notAppliedText);
    throw error;
  }
  const action = outcome.action;
  const feedback = outcome.feedback ?? "Task Alignment returned no feedback.";
  const todosText = action === "allow" ? appliedText : notAppliedText;
  await traceAlignment(input.client, input.sessionID, identity, action, "todowrite", feedback, outcome.selector, goalsText, todosText);
  await recordTodoDecision(input.sessionID, outcome);
  return outcome;
}

export async function guardTodoWrite(input: TodoWriteGuardInput): Promise<void> {
  let outcome: AlignmentOutcome;
  try {
    outcome = await validateTodoWrite(input);
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("Task Alignment blocked todowrite:")) throw error;
    throw new Error(`Task Alignment blocked todowrite: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (outcome.action === "allow") return;
  throw new Error(`Task Alignment blocked todowrite: ${outcome.feedback ?? "the proposed update is not justified"}`);
}

async function recordTodoDecision(sessionID: string, outcome: AlignmentOutcome): Promise<void> {
  const blocked = outcome.action === "block";
  await appendDecision(sessionDirectory(sessionID), {
    timestamp: new Date().toISOString(),
    schemaVersion: 1,
    sessionID,
    assistantID: null,
    event: "TODO_WRITE_ALIGNMENT",
    decision: blocked ? "alignment-todowrite-blocked" : "alignment-todowrite-allowed",
    reason: outcome.feedback ?? null,
    previousPhase: null,
    nextPhase: null,
    ignored: false,
    verdict: { action: outcome.action },
    capture: { selector: outcome.selector, attempts: outcome.attempts, failures: outcome.failures },
    error: null,
    effects: [],
    effectResults: [],
    previousState: null,
    stateSnapshot: null,
  });
}
