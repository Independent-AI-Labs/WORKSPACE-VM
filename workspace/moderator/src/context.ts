import { formatGoals, type GoalFact } from "./goals.ts";
import { DEFAULT_MODERATOR_CONFIG, type ModeratorConfig } from "./moderator-config.ts";
import { modeMessage } from "./prompt.ts";
import type { AgentMode, MessageFact, TodoFact } from "./types.ts";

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
    current = current.info.parentID !== undefined ? byID.get(current.info.parentID) : undefined;
  }
  return undefined;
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

export function truncateToolOutput(text: string, limit: number = DEFAULT_MODERATOR_CONFIG.limits.toolOutputChars): string {
  if (text.length <= limit) return text;
  return `${text.slice(0, limit)}\n[truncated]`;
}

function skipped(message: MessageFact): boolean {
  return isInjectedUser(message) || isSyntheticUser(message) || isCompaction(message);
}

function parentOf(message: MessageFact, byID: ReadonlyMap<string, MessageFact>): MessageFact | undefined {
  return message.info.parentID === undefined ? undefined : byID.get(message.info.parentID);
}

function toolLine(part: MessageFact["parts"][number], outputChars: number): string | null {
  if (part.type !== "tool" || typeof part.tool !== "string") return null;
  const input = part.state?.input === undefined ? "" : JSON.stringify(part.state.input);
  return `${part.tool} input=${input} output=${truncateToolOutput(part.state?.output ?? "", outputChars)}`;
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

function collectPrompts(
  anchor: MessageFact | undefined,
  messages: readonly MessageFact[],
  byID: ReadonlyMap<string, MessageFact>,
  visited: Set<string>,
): string[] {
  const promptsNewestFirst: string[] = [];
  let current = anchor;
  while (current) {
    const id = current.info.id ?? "";
    if (visited.has(id)) throw new Error(`moderator detected a parent cycle at message '${id}'`);
    visited.add(id);
    if (!skipped(current) && current.info.role === "user") {
      const text = assistantText(current).trim();
      promptsNewestFirst.push(text.length > 0 ? text : EMPTY_USER_PROMPT);
    }
    const parent = parentOf(current, byID);
    // A moderator-injected message is stored as a session root, so the chain
    // ends there; the conversation it continued is the earlier session history.
    if (parent === undefined && current.info.role === "user" && skipped(current)) {
      current = precedingRealUser(current, messages, visited);
      continue;
    }
    current = parent;
  }
  return promptsNewestFirst.reverse();
}

function precedingRealUser(
  from: MessageFact,
  messages: readonly MessageFact[],
  visited: ReadonlySet<string>,
): MessageFact | undefined {
  const start = messages.findIndex((message) => message.info.id === from.info.id);
  for (let index = start - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message === undefined || visited.has(message.info.id ?? "")) continue;
    if (message.info.role === "user" && !skipped(message)) return message;
  }
  return undefined;
}

function collectAssistants(
  assistant: MessageFact | undefined,
  byID: ReadonlyMap<string, MessageFact>,
): MessageFact[] {
  const visited = new Set<string>();
  const assistants: MessageFact[] = [];
  let current = assistant;
  while (current) {
    const id = current.info.id ?? "";
    if (visited.has(id)) throw new Error(`moderator detected a parent cycle at message '${id}'`);
    visited.add(id);
    if (!skipped(current) && current.info.role === "user") break;
    if (!skipped(current) && current.info.role === "assistant") assistants.push(current);
    current = parentOf(current, byID);
  }
  return assistants;
}

export function selectWindow(
  assistant: MessageFact | undefined,
  messages: readonly MessageFact[],
  config: ModeratorConfig = DEFAULT_MODERATOR_CONFIG,
  promptAnchor?: MessageFact,
): { response: string; prompts: string[]; toolActivity: string[] } {
  const byID = new Map(messages.map((message) => [message.info.id ?? "", message]));
  const assistants = collectAssistants(assistant, byID);
  const prompts = collectPrompts(promptAnchor ?? assistant, messages, byID, new Set<string>());
  const toolActivity: string[] = [];
  for (const message of assistants) {
    for (const part of [...message.parts].reverse()) {
      const line = toolLine(part, config.limits.toolOutputChars);
      if (line !== null) toolActivity.push(line);
    }
  }
  const response = assistants.map((message) => assistantText(message)).filter((text) => text.length > 0).join("\n\n");
  return { response, prompts: prompts.length > 0 ? prompts : [EMPTY_USER_PROMPT], toolActivity };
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
}, limit: number = DEFAULT_MODERATOR_CONFIG.limits.contextTokens): string {
  const sections: string[] = [
    "The agent's latest response (judge this):",
    input.previousResponse,
  ];
  if (input.toolActivity.length > 0) {
    sections.push("", "Tool calls:", ...input.toolActivity.map((entry) => `- ${entry}`));
  }
  const userMessages = fitPrompts(input.userMessages, limit);
  sections.push(
    "",
    "User request(s):",
    userMessages.length > 0
      ? userMessages.map((message) => `- ${message.trim().length > 0 ? message : EMPTY_USER_PROMPT}`).join("\n")
      : "- (none recorded)",
  );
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
