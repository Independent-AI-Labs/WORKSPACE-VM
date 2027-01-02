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

/** A new time for the todo at one position. It is saved only while the todo still reads `before`. */
export interface TimeChange {
  position: number;
  before: string;
  after: string;
}

export type SaveTimes = (sessionID: string, changes: TimeChange[]) => Promise<void>;

export interface TimerClient {
  session: {
    messages(input: { path: { id: string }; query: { limit: number } }): Promise<{ data?: TimerMessage[]; error?: unknown }>;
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
  /** Without it, times change only when the agent writes the list. */
  save?: SaveTimes;
  /** The session this server was started for. Its timers run before its first event. */
  sessionID?: string;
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

  if (options.sessionID !== undefined) getSession(options.sessionID);

  const isActive = async (sessionID: string, session: SessionState): Promise<boolean> => {
    if (session.busy) return true;
    const result = await options.client.session.messages({ path: { id: sessionID }, query: { limit: 1 } });
    const newest = newestMessageTime(requireData(result, `todo-timer message read failed for session ${sessionID}`));
    return newest !== undefined && now() - newest <= IDLE_LIMIT_MS;
  };

  /** Shows the current times. Only the minute tick passes minutes = 1. */
  const updateSession = async (sessionID: string, session: SessionState, minutes: 0 | 1): Promise<void> => {
    if (options.save === undefined) return;
    const result = await options.client.session.todo({ path: { id: sessionID } });
    const todos = requireData(result, `todo-timer todo read failed for session ${sessionID}`);
    if (todos.length === 0) return;
    const active = await isActive(sessionID, session);
    const changes: TimeChange[] = [];
    for (const [position, todo] of todos.entries()) {
      const base = normalizeBase(todo.content);
      let entry = session.entries.get(base);
      if (entry === undefined) {
        entry = { elapsedMinutes: parseElapsedMinutes(todo.content) ?? 0, frozen: false };
        session.entries.set(base, entry);
      }
      entry.frozen = isFrozenStatus(todo.status);
      if (active && !entry.frozen) entry.elapsedMinutes += minutes;
      const after = formatTodoContent(base, entry.elapsedMinutes, !active && !entry.frozen);
      if (after !== todo.content) changes.push({ position, before: todo.content, after });
    }
    if (changes.length > 0) await options.save(sessionID, changes);
  };

  const logFailure = (sessionID: string, error: unknown): void => {
    console.error(`[workspace-todo-timer] update failed for ${sessionID}: ${error instanceof Error ? error.message : String(error)}`);
  };

  const tick = async (): Promise<void> => {
    for (const [sessionID, session] of sessions) {
      try {
        await updateSession(sessionID, session, 1);
      } catch (error) {
        logFailure(sessionID, error);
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
        if (status === "busy" && !session.busy) {
          session.busy = true;
          // Work resumed, so the paused mark goes away now and not at the next minute.
          updateSession(sessionID, session, 0).catch((error: unknown) => logFailure(sessionID, error));
        } else if (status === "idle") session.busy = false;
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

  if (options.save !== undefined && options.schedule !== false) {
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
