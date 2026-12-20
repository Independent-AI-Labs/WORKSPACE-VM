import { formatTodoContent, isFrozenStatus, normalizeBase, parseElapsedMinutes } from "./timer.ts";

export interface TodoItem {
  content: string;
  status: string;
  priority?: string;
  [key: string]: unknown;
}

export interface TimerMessage {
  info?: {
    time?: {
      created?: number;
    };
  };
}

export interface TimerRequestResult {
  data?: unknown;
  error?: unknown;
  response?: { ok?: boolean; status?: number };
}

export interface TimerRequestClient {
  put(input: {
    url: string;
    path: { id: string };
    body: { todos: TodoItem[] };
    headers: Record<string, string>;
  }): Promise<TimerRequestResult>;
}

export interface TimerClient {
  _client: TimerRequestClient;
  session: {
    messages(input: { path: { id: string } }): Promise<{ data?: TimerMessage[]; error?: unknown }>;
    todo(input: { path: { id: string } }): Promise<{ data?: TodoItem[]; error?: unknown }>;
  };
}

export interface TimerPluginInput {
  sessionID: string;
  args: Record<string, unknown>;
}

export interface TimerPluginEvent {
  type?: unknown;
  properties?: unknown;
  event?: { type?: unknown; properties?: unknown };
}

export interface TodoTimerHooks {
  event: (incoming: TimerPluginEvent) => void;
  "tool.execute.before": (input: TimerPluginInput, output: { args: Record<string, unknown> }) => Promise<void>;
  dispose: () => Promise<void>;
}

export interface TodoTimerOptions {
  client: TimerClient;
  now?: () => number;
  schedule?: boolean;
  intervalMs?: number;
}

interface Entry {
  elapsedMinutes: number;
  frozen: boolean;
}

interface SessionState {
  busy: boolean;
  entries: Map<string, Entry>;
}

const IDLE_LIMIT_MS = 5 * 60_000;
const TICK_MS = 60_000;

export function createTodoTimer(options: TodoTimerOptions): { hooks: TodoTimerHooks; tick: () => Promise<void>; dispose: () => void } {
  const now = options.now ?? Date.now;
  const sessions = new Map<string, SessionState>();
  let timer: NodeJS.Timeout | undefined;

  const getSession = (sessionID: string): SessionState => {
    const existing = sessions.get(sessionID);
    if (existing !== undefined) return existing;
    const created: SessionState = { busy: false, entries: new Map() };
    sessions.set(sessionID, created);
    return created;
  };

  const putTodos = async (sessionID: string, todos: readonly TodoItem[]): Promise<void> => {
    const result = await options.client._client.put({
      url: "/session/{id}/todo",
      path: { id: sessionID },
      body: { todos: [...todos] },
      headers: { "Content-Type": "application/json" },
    });
    if (result.error !== undefined) throw new Error(`todo-timer update failed for session ${sessionID}`);
    if (result.response?.ok === false) {
      throw new Error(`todo-timer update failed for session ${sessionID}: HTTP ${result.response.status ?? "unknown"}`);
    }
  };

  const tickSession = async (sessionID: string, session: SessionState): Promise<void> => {
    const [todoResult, messageResult] = await Promise.all([
      options.client.session.todo({ path: { id: sessionID } }),
      options.client.session.messages({ path: { id: sessionID } }),
    ]);
    const todos = requireData(todoResult, `todo-timer todo read failed for session ${sessionID}`);
    if (todos.length === 0) return;
    const newest = newestMessageTime(requireData(messageResult, `todo-timer message read failed for session ${sessionID}`));
    const active = session.busy || (newest !== undefined && now() - newest <= IDLE_LIMIT_MS);
    let changed = false;
    const next = todos.map((todo) => {
      const base = normalizeBase(todo.content);
      let entry = session.entries.get(base);
      if (entry === undefined) {
        entry = { elapsedMinutes: parseElapsedMinutes(todo.content) ?? 0, frozen: false };
        session.entries.set(base, entry);
      }
      entry.frozen = isFrozenStatus(todo.status);
      if (active && !entry.frozen) entry.elapsedMinutes += 1;
      const content = formatTodoContent(base, entry.elapsedMinutes);
      if (content !== todo.content) changed = true;
      return { ...todo, content };
    });
    if (changed) await putTodos(sessionID, next);
  };

  const tick = async (): Promise<void> => {
    for (const [sessionID, session] of sessions) {
      try {
        await tickSession(sessionID, session);
      } catch (error) {
        console.error(`[workspace-todo-timer] tick failed for ${sessionID}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  };

  const hooks: TodoTimerHooks = {
    event: (incoming) => {
      const event = incoming.event ?? incoming;
      const properties = isRecord(event.properties) ? event.properties : {};
      const sessionID = readSessionID(properties);
      if (sessionID === undefined) return;
      const session = getSession(sessionID);
      if (event.type === "session.status") {
        const status = isRecord(properties.status) ? properties.status.type : undefined;
        if (status === "busy") session.busy = true;
        else if (status === "idle") session.busy = false;
      }
    },
    "tool.execute.before": async (input, output) => {
      if (!input.sessionID) return;
      if (!Array.isArray(output.args.todos)) return;
      const session = getSession(input.sessionID);
      const next = output.args.todos.map((raw) => {
        if (!isTodo(raw)) return raw;
        const base = normalizeBase(raw.content);
        const existing = session.entries.get(base);
        const elapsed = existing?.elapsedMinutes ?? parseElapsedMinutes(raw.content) ?? 0;
        session.entries.set(base, { elapsedMinutes: elapsed, frozen: isFrozenStatus(raw.status) });
        return { ...raw, content: formatTodoContent(base, elapsed) };
      });
      output.args.todos = next;
    },
    dispose: async () => {
      if (timer !== undefined) clearInterval(timer);
      timer = undefined;
    },
  };

  if (options.schedule !== false) {
    timer = setInterval(() => {
      tick().catch((error: unknown) => {
        console.error(`[workspace-todo-timer] timer failed: ${error instanceof Error ? error.message : String(error)}`);
      });
    }, options.intervalMs ?? TICK_MS);
    timer.unref();
  }

  return { hooks, tick, dispose: () => { if (timer !== undefined) clearInterval(timer); timer = undefined; } };
}

export function newestMessageTime(messages: readonly TimerMessage[]): number | undefined {
  let newest: number | undefined;
  for (const message of messages) {
    const created = message.info?.time?.created;
    if (typeof created === "number" && (newest === undefined || created > newest)) newest = created;
  }
  return newest;
}

function readSessionID(properties: Record<string, unknown>): string | undefined {
  if (typeof properties.sessionID === "string" && properties.sessionID.length > 0) return properties.sessionID;
  if (isRecord(properties.info) && typeof properties.info.sessionID === "string" && properties.info.sessionID.length > 0) {
    return properties.info.sessionID;
  }
  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isTodo(value: unknown): value is TodoItem {
  return isRecord(value) && typeof value.content === "string" && typeof value.status === "string";
}

function requireData<T>(result: { data?: T; error?: unknown }, label: string): T {
  if (result.error !== undefined) throw new Error(`${label}: ${String(result.error)}`);
  if (result.data === undefined) throw new Error(`${label}: missing data`);
  return result.data;
}
