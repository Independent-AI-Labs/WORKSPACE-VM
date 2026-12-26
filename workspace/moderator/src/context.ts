import { attachmentLines, clip, decisionLine, FEEDBACK_CHARS, FEEDBACK_NOTES, fitNewest, toolLine } from "./evidence.ts";
import { formatGoals, type GoalFact } from "./goals.ts";
import { DEFAULT_MODERATOR_CONFIG, type ModeratorConfig } from "./moderator-config.ts";
import { modeMessage } from "./prompt.ts";
import type { AgentMode, CaseExtras, MessageFact, TodoFact } from "./types.ts";

export const EMPTY_USER_PROMPT = "Continue the unfinished work.";
const INJECTED_MESSAGE = /^[^\p{L}\p{N}]*(?:Automated Moderation:|Task Alignment:)/u;
const ROOT_BLOCK_FENCE = /```(?:bash|sh|shell|zsh)?\s*\n([\s\S]*?)```/gi;
const ROOT_BLOCK_COMMAND = /(?:^|[;&|()]\s*|\b(?:if|then|do)\s+)sudo(?:\s|$)/m;

export function assistantText(message: MessageFact): string {
  return message.parts
    .filter((part) => part.type === "text" && part.synthetic !== true && typeof part.text === "string")
    .map((part) => part.text ?? "")
    .join("\n")
    .trim();
}

export function isSyntheticUser(message: MessageFact): boolean {
  if (message.info.role !== "user") return false;
  if (message.info.summary === true) return true;
  // OpenCode stores a compaction request as a user message with no text.
  if (message.parts.some((part) => part.type === "compaction")) return true;
  return message.parts.some((part) => part.synthetic === true
    && (part.metadata?.compaction_continue === true || part.metadata?.moderation === true));
}

export function isInjectedUser(message: MessageFact): boolean {
  if (message.info.role === "user" && message.parts.some((part) => part.metadata?.moderation === true)) return true;
  return INJECTED_MESSAGE.test(assistantText(message));
}

export function isTerminal(message: MessageFact): boolean {
  const info = message.info;
  return info.time?.created !== undefined && (info.finish === "stop" || info.summary === true);
}

export function isPlan(message: MessageFact): boolean {
  return message.info.mode === "plan" || message.info.agent === "plan";
}

export function isAnswer(message: MessageFact): boolean {
  return message.info.mode === "answer" || message.info.agent === "answer";
}

export function isCompaction(message: MessageFact): boolean {
  return message.info.summary === true || message.info.agent === "compaction" || message.info.mode === "compaction";
}

export function isAbortedError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  return (error as { name?: unknown }).name === "MessageAbortedError";
}

export function isAbortedAssistant(message: MessageFact | undefined): boolean {
  return message?.info.role === "assistant" && isAbortedError(message.info.error);
}

export function newestModeratedAssistant(messages: readonly MessageFact[]): MessageFact | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message.info.role !== "assistant") continue;
    return message;
  }
  return undefined;
}

export function newestRealUser(messages: readonly MessageFact[]): MessageFact | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message.info.role === "user" && !skipped(message)) return message;
  }
  return undefined;
}

export function newestTerminalAssistant(messages: readonly MessageFact[]): MessageFact | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message.info.role === "assistant" && isTerminal(message)) return message;
  }
  return undefined;
}

export function messagesThroughAssistant(messages: readonly MessageFact[], assistantID: string | undefined): readonly MessageFact[] {
  const index = messages.findIndex((message) => message.info.id === assistantID);
  return index < 0 ? messages : messages.slice(0, index + 1);
}

export function realUserAncestor(assistant: MessageFact | undefined, messages: readonly MessageFact[]): MessageFact | undefined {
  const byID = new Map(messages.map((message) => [message.info.id ?? "", message]));
  const visited = new Set<string>();
  let current: MessageFact | undefined = assistant;
  while (current) {
    const id = current.info.id ?? "";
    if (visited.has(id)) throw new Error(`moderator detected a parent cycle at message '${id}'`);
    visited.add(id);
    if (current.info.role === "user" && !isInjectedUser(current) && !isSyntheticUser(current)) return current;
    const parent: MessageFact | undefined = current.info.parentID !== undefined ? byID.get(current.info.parentID) : undefined;
    // Stored user messages have no parent, so a moderator note or compaction
    // marker ends the chain. The request it continued is earlier in the session.
    if (parent === undefined) return newestRealUser(messages.slice(0, indexOfMessage(messages, current)));
    current = parent;
  }
  return undefined;
}

function indexOfMessage(messages: readonly MessageFact[], message: MessageFact | undefined): number {
  return message === undefined ? -1 : messages.findIndex((candidate) => candidate.info.id === message.info.id);
}

export function inBranch(message: MessageFact | undefined, messages: readonly MessageFact[], originID: string | null): boolean {
  if (message === undefined || originID === null) return false;
  const byID = new Map(messages.map((candidate) => [candidate.info.id ?? "", candidate]));
  const visited = new Set<string>();
  let current: MessageFact | undefined = message;
  while (current) {
    const id = current.info.id ?? "";
    if (visited.has(id)) throw new Error(`moderator detected a parent cycle at message '${id}'`);
    visited.add(id);
    if (id === originID) return true;
    current = current.info.parentID !== undefined ? byID.get(current.info.parentID) : undefined;
  }
  return false;
}

function skipped(message: MessageFact): boolean {
  return isInjectedUser(message) || isSyntheticUser(message) || isCompaction(message);
}

export function fitPrompts(prompts: readonly string[], limit: number): string[] {
  const keptNewestFirst: string[] = [];
  let promptChars = 0;
  for (let index = prompts.length - 1; index >= 0; index -= 1) {
    const raw = (prompts[index] ?? "").trim();
    const prompt = raw.length > 0 ? raw : EMPTY_USER_PROMPT;
    const separator = keptNewestFirst.length > 0 ? 1 : 0;
    if (keptNewestFirst.length === 0 || promptChars + prompt.length + separator <= limit) {
      keptNewestFirst.push(prompt);
      promptChars += prompt.length + separator;
    } else {
      break;
    }
  }
  return keptNewestFirst.reverse();
}

function promptText(message: MessageFact): string {
  const text = [assistantText(message), ...attachmentLines(message)].filter((line) => line.length > 0).join("\n");
  return text.length > 0 ? text : EMPTY_USER_PROMPT;
}

export interface SelectedWindow {
  response: string;
  earlierSteps: string[];
  prompts: string[];
  toolActivity: string[];
  decisions: string[];
  moderatorFeedback: string[];
}

/**
 * Selects by message order, not by parent links: OpenCode parents every step to
 * the latest user message and stores user messages without a parent.
 * All lists are chronological.
 */
export function selectWindow(
  assistant: MessageFact | undefined,
  messages: readonly MessageFact[],
  config: ModeratorConfig = DEFAULT_MODERATOR_CONFIG,
  promptAnchor?: MessageFact,
): SelectedWindow {
  const limit = config.limits.toolOutputChars;
  const assistantIndex = indexOfMessage(messages, assistant);
  const end = Math.max(assistantIndex, indexOfMessage(messages, promptAnchor));
  const scope = end < 0 ? messages : messages.slice(0, end + 1);
  const prompts = scope.filter((message) => message.info.role === "user" && !skipped(message)).map(promptText);
  const turnStart = indexOfMessage(messages, newestRealUser(messages.slice(0, assistantIndex + 1)));
  const steps = messages.slice(turnStart + 1, assistantIndex + 1)
    .filter((message) => message.info.role === "assistant" && !skipped(message));
  const texts = steps.map(assistantText).filter((text) => text.length > 0);
  return {
    response: texts.at(-1) ?? "",
    earlierSteps: texts.slice(0, -1),
    prompts: prompts.length > 0 ? prompts : [EMPTY_USER_PROMPT],
    toolActivity: steps.flatMap((message) => message.parts.map((part) => toolLine(part, limit))).filter((line) => line !== null),
    decisions: scope.filter((message) => message.info.role === "assistant")
      .flatMap((message) => message.parts.map((part) => decisionLine(part, limit))).filter((line) => line !== null),
    moderatorFeedback: scope.filter((message) => message.info.role === "user" && isInjectedUser(message))
      .slice(-FEEDBACK_NOTES).map((message) => clip(assistantText(message), FEEDBACK_CHARS)),
  };
}

export function detectsRootBlock(text: string): boolean {
  for (const match of text.matchAll(ROOT_BLOCK_FENCE)) {
    if (ROOT_BLOCK_COMMAND.test(match[1])) return true;
  }
  return false;
}

export function buildCaseState(input: {
  todos: readonly TodoFact[];
  goals?: readonly GoalFact[];
  previousResponse: string;
  userMessages: readonly string[];
  toolActivity: readonly string[];
  agentMode: AgentMode;
  extras?: CaseExtras;
}, limit: number = DEFAULT_MODERATOR_CONFIG.limits.contextTokens): string {
  const sections: string[] = [
    "The agent's latest response (judge this):",
    input.previousResponse,
  ];
  // Each budget is in characters; the whole input may use four per token. The
  // unused share is left for the response, goals, todos and system prompt.
  const list = (title: string, entries: readonly string[], budget: number): void => {
    if (entries.length > 0) sections.push("", title, ...fitNewest(entries, budget).map((entry) => `- ${entry}`));
  };
  const extras = input.extras;
  list("Earlier assistant text in this turn (context only):", extras?.earlierSteps ?? [], limit / 4);
  list("Tool calls:", input.toolActivity, limit);
  const userMessages = fitPrompts(input.userMessages, limit);
  const omitted = input.userMessages.length - userMessages.length;
  sections.push("", "User request(s):");
  if (omitted > 0) sections.push(`- [${omitted} older omitted]`);
  sections.push(
    userMessages.length > 0
      ? userMessages.map((message) => `- ${message.trim().length > 0 ? message : EMPTY_USER_PROMPT}`).join("\n")
      : "- (none recorded)",
  );
  list("User decisions (oldest first):", extras?.decisions ?? [], limit / 2);
  list("Parent session user requests:", extras?.scope?.parentRequests ?? [], limit / 4);
  list("Parent session user decisions:", extras?.scope?.parentDecisions ?? [], limit / 4);
  list("Recent moderator messages (not from the user):", extras?.moderatorFeedback ?? [], limit / 4);
  if (extras?.scope !== undefined) sections.push("", `Working directory: ${extras.scope.directory}`);
  if (extras?.planMode === true) sections.push("", "The agent is in plan mode: it plans and does not edit project files.");
  const goalsText = formatGoals(input.goals ?? []);
  if (goalsText.length > 0) sections.push("", goalsText);
  if (input.todos.length > 0) sections.push("", "Tracked todos:", summarizeTodos(input.todos));
  sections.push("", modeMessage(input.agentMode));
  const text = sections.join("\n");
  assertFitsModeratorContext(text, limit);
  return text;
}

export function assertFitsModeratorContext(text: string, limit: number = DEFAULT_MODERATOR_CONFIG.limits.contextTokens): void {
  const tokens = Math.ceil(text.length / 4);
  if (tokens > limit) throw new Error(`moderator context is ${tokens} tokens and configured limit is ${limit}`);
}

export function isContextLimitError(message: string): boolean {
  return message.includes("moderator context is");
}

export function summarizeTodos(todos: readonly TodoFact[]): string {
  return todos.map((todo) => `- [${todo.status ?? "unknown"}] ${todo.content ?? "(untitled)"}`).join("\n");
}
