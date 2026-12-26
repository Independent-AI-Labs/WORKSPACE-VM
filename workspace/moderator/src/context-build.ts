import {
  assistantText,
  detectsRootBlock,
  inBranch,
  isAnswer,
  isCompaction,
  isInjectedUser,
  isPlan,
  isTerminal,
  newestModeratedAssistant,
  realUserAncestor,
  selectWindow,
  type SelectedWindow,
} from "./context.ts";
import type { GoalFact } from "./goals.ts";
import { DEFAULT_MODERATOR_CONFIG, type ModeratorConfig } from "./moderator-config.ts";
import type { PromptIdentity } from "./prompt-identity.ts";
import type { CaseExtras, MessageFact, ModerationState, SessionScope, TodoFact, TurnFact } from "./types.ts";

export interface LoadedContext {
  turn: TurnFact;
  identity: PromptIdentity;
  todos: readonly TodoFact[];
  goals: readonly GoalFact[];
  originUserID: string | null;
  prompts: string[];
  toolActivity: string[];
  response: string;
  extras: CaseExtras;
}

export interface ContextSession {
  state: ModerationState;
  moderatorMessageIDs: ReadonlySet<string>;
}

export function buildContext(
  messages: readonly MessageFact[],
  todos: readonly TodoFact[],
  goals: readonly GoalFact[],
  identity: PromptIdentity,
  session: ContextSession,
  force = false,
  config: ModeratorConfig = DEFAULT_MODERATOR_CONFIG,
  scope?: SessionScope,
): LoadedContext {
  const assistant = newestModeratedAssistant(messages);
  const assistantIndex = assistant === undefined ? -1 : messages.findIndex((message) => message.info.id === assistant.info.id);
  const following = assistantIndex >= 0 ? messages.slice(assistantIndex + 1) : [];
  const origin = realUserAncestor(assistant, messages);
  const originUserID = origin?.info.id ?? null;
  const selected = selectWindow(assistant, messages, config);
  const response = assistant === undefined ? "" : assistantText(assistant);
  const turn: TurnFact = {
    assistantID: assistant?.info.id ?? null,
    userMessageID: originUserID,
    agentMode: assistant !== undefined && isAnswer(assistant) ? "answer" : "build",
    todosOpen: todos.filter((todo) => todo.status !== "completed").length,
    terminal: assistant !== undefined && isTerminal(assistant),
    duplicate: !force && assistant?.info.id !== undefined && assistant.info.id === session.state.lastTerminalAssistantID,
    compaction: assistant !== undefined && isCompaction(assistant),
    assistantError: assistant?.info.error !== undefined && assistant.info.error !== null,
    userNewer: following.some((message) => message.info.role === "user" && !isInjectedUser(message) && !session.moderatorMessageIDs.has(message.info.id ?? "")),
    moderatorTrace: assistant !== undefined && isInjectedUser(assistant),
    planMode: assistant !== undefined && isPlan(assistant),
    rootBlocked: detectsRootBlock(response),
    blockerDiscussion: session.state.blocker !== null && inBranch(origin, messages, session.state.blocker.originUserID),
    newCycle: originUserID !== null && originUserID !== session.state.realUserCycleID,
  };
  return {
    turn,
    identity,
    todos,
    goals,
    originUserID,
    prompts: selected.prompts,
    toolActivity: selected.toolActivity,
    response: selected.response.length > 0 ? selected.response : response,
    extras: caseExtras(selected, assistant, scope),
  };
}

export function caseExtras(selected: SelectedWindow, assistant: MessageFact | undefined, scope?: SessionScope): CaseExtras {
  return {
    earlierSteps: selected.earlierSteps,
    decisions: selected.decisions,
    moderatorFeedback: selected.moderatorFeedback,
    planMode: assistant !== undefined && isPlan(assistant),
    ...(scope === undefined ? {} : { scope }),
  };
}

export function contextIdentity(context: LoadedContext | null): PromptIdentity {
  if (context === null) throw new Error("moderator message ran without session identity");
  return context.identity;
}
