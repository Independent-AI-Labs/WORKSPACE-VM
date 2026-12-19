import { requireData } from "./client-read.ts";
import { loadGoalChain, type GoalFact } from "./goals.ts";
import { DEFAULT_MODERATOR_CONFIG } from "./moderator-config.ts";
import { parsePromptIdentity, type PromptIdentity } from "./prompt-identity.ts";
import type { MessageFact, TodoFact } from "./types.ts";

export interface SessionGetData {
  revert?: { messageID?: string };
  directory?: string;
  agent?: string;
  model?: { id?: string; providerID?: string; variant?: string };
}

export interface SessionSource {
  session: {
    messages(input: { path: { id: string } }): Promise<{ data?: MessageFact[]; error?: unknown }>;
    get(input: { path: { id: string } }): Promise<{ data?: SessionGetData; error?: unknown }>;
    todo(input: { path: { id: string } }): Promise<{ data?: TodoFact[]; error?: unknown }>;
  };
}

export interface SessionView {
  messages: MessageFact[];
  directory: string;
  identity: PromptIdentity;
  revertMessageID?: string;
}

export interface SessionTurn {
  messages: MessageFact[];
  directory: string;
  identity: PromptIdentity;
  todos: TodoFact[];
  goals: GoalFact[];
}

export async function loadSessionView(client: SessionSource, sessionID: string): Promise<SessionView> {
  const [messageResult, sessionResult] = await Promise.all([
    client.session.messages({ path: { id: sessionID } }),
    client.session.get({ path: { id: sessionID } }),
  ]);
  const messages = requireData(messageResult, "moderator session.messages");
  const session = requireData(sessionResult, "moderator session.get");
  const directory = session.directory;
  if (typeof directory !== "string" || directory.length === 0) {
    throw new Error(`moderator session '${sessionID}' has no working directory`);
  }
  const identity = parsePromptIdentity(sessionID, session);
  const cutoff = session.revert?.messageID;
  return {
    messages: cutoff === undefined ? messages : messages.filter((message) => (message.info.id ?? "") < cutoff),
    directory,
    identity,
    ...(cutoff === undefined ? {} : { revertMessageID: cutoff }),
  };
}

export async function loadSessionTurn(client: SessionSource, sessionID: string, goalsRoot: string, maxGoalBytes: number = DEFAULT_MODERATOR_CONFIG.limits.goalBytes): Promise<SessionTurn> {
  const [view, todoResult] = await Promise.all([
    loadSessionView(client, sessionID),
    client.session.todo({ path: { id: sessionID } }),
  ]);
  const todos = requireData(todoResult, "moderator session.todo");
  const goals = await loadGoalChain(goalsRoot, sessionID, view.directory, maxGoalBytes);
  return { messages: view.messages, directory: view.directory, identity: view.identity, todos, goals };
}
