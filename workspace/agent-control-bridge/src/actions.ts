import type { StopErrorReason } from "./protocol.ts";

interface RawTransport {
  get?(input: { url: string; query?: Record<string, string> }): Promise<unknown>;
  post?(input: {
    url: string;
    path?: Record<string, string>;
    query?: Record<string, string>;
    body?: unknown;
    headers?: Record<string, string>;
  }): Promise<unknown>;
}

export type PromptApiVersion = 1 | 2;

export interface AgentControlClient {
  session: {
    abort(input: {
      path: { id: string };
      query: { directory: string };
    }): Promise<unknown>;
    status?(input: {
      query: { directory: string };
    }): Promise<{ data?: unknown }>;
  };
  instance: {
    dispose(input: {
      query: { directory: string };
    }): Promise<unknown>;
  };
  permission?: {
    list?(input: { query: { directory: string } }): Promise<unknown>;
    reply?(input: {
      path: { requestID: string };
      query: { directory: string };
      body: { reply: string };
    }): Promise<unknown>;
    postSessionIdPermissionsPermissionId?(input: {
      path: { id: string; permissionID: string };
      query: { directory: string };
      body: { response: string };
    }): Promise<unknown>;
  };
  question?: {
    list?(input: { query: { directory: string } }): Promise<unknown>;
    reply?(input: {
      path: { requestID: string };
      query: { directory: string };
      body: { answers: unknown };
    }): Promise<unknown>;
    reject?(input: {
      path: { requestID: string };
      query: { directory: string };
    }): Promise<unknown>;
  };
  _client?: RawTransport;
}

async function rawGet(
  client: AgentControlClient,
  url: string,
  directory: string,
): Promise<unknown> {
  const get = client._client?.get;
  if (get === undefined) return undefined;
  return get.call(client._client, { url, query: { directory } });
}

async function rawPost(
  client: AgentControlClient,
  input: {
    url: string;
    path?: Record<string, string>;
    query: { directory: string };
    body?: unknown;
  },
): Promise<unknown> {
  const post = client._client?.post;
  if (post === undefined) {
    throw new Error(`plugin client has no raw post operation for ${input.url}`);
  }
  return post.call(client._client, {
    ...input,
    headers: { "Content-Type": "application/json" },
  });
}

export interface ProcessPromptLists {
  permissions?: unknown;
  questions?: unknown;
}

export class StopTimeoutError extends Error {
  readonly reason: StopErrorReason = "timeout";

  constructor(message: string) {
    super(message);
    this.name = "StopTimeoutError";
  }
}

export function remainingMs(deadline: number, now: () => number = Date.now): number {
  return deadline - now();
}

export function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  if (timeoutMs <= 0) {
    return Promise.reject(new StopTimeoutError(`${label} timed out`));
  }
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new StopTimeoutError(`${label} timed out`));
    }, timeoutMs);
    timer.unref();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

export async function listSessionStatuses(
  client: AgentControlClient,
  directory: string,
  timeoutMs: number,
): Promise<Record<string, string>> {
  if (client.session.status !== undefined) {
    const result = await withTimeout(
      client.session.status({ query: { directory } }),
      timeoutMs,
      "session status",
    );
    return parseStatusMap(result);
  }
  const raw = await withTimeout(rawGet(client, "/session/status", directory), timeoutMs, "session status");
  return parseStatusMap(raw);
}

function parseStatusMap(result: unknown): Record<string, string> {
  const data =
    typeof result === "object" && result !== null && "data" in result
      ? (result as { data?: unknown }).data
      : result;
  if (typeof data !== "object" || data === null || Array.isArray(data)) return {};
  const statuses: Record<string, string> = {};
  for (const [sessionID, value] of Object.entries(data as Record<string, unknown>)) {
    if (!/^ses_[A-Za-z0-9]+$/.test(sessionID)) continue;
    const type =
      typeof value === "string"
        ? value
        : typeof value === "object" && value !== null && "type" in value
          ? (value as { type?: unknown }).type
          : undefined;
    if (typeof type === "string") statuses[sessionID] = type;
  }
  return statuses;
}

export async function abortSession(
  client: AgentControlClient,
  sessionID: string,
  directory: string,
  timeoutMs: number,
): Promise<void> {
  await withTimeout(
    client.session.abort({ path: { id: sessionID }, query: { directory } }),
    timeoutMs,
    "session abort",
  );
}

export async function disposeInstance(
  client: AgentControlClient,
  directory: string,
  timeoutMs: number,
): Promise<void> {
  await withTimeout(
    client.instance.dispose({ query: { directory } }),
    timeoutMs,
    "instance dispose",
  );
}

export async function closeInstance(
  client: AgentControlClient,
  sessionID: string,
  directory: string,
  timeoutMs: number,
  now: () => number = Date.now,
  log: (message: string) => void = () => {},
): Promise<void> {
  const deadline = now() + timeoutMs;
  const abortBudget = Math.min(750, Math.max(1, remainingMs(deadline, now)));
  try {
    await abortSession(client, sessionID, directory, abortBudget);
  } catch (error) {
    log(`close abort attempt did not complete session=${sessionID} reason=${errorMessage(error)}`);
  }
  const disposeBudget = Math.max(1, remainingMs(deadline, now));
  await disposeInstance(client, directory, disposeBudget);
}

function unwrapData(value: unknown): unknown {
  if (typeof value === "object" && value !== null && "data" in value) {
    return (value as { data?: unknown }).data;
  }
  return value;
}

export async function listProcessPrompts(
  client: AgentControlClient,
  directory: string,
  timeoutMs: number,
): Promise<ProcessPromptLists> {
  const permissionList = client.permission?.list
    ? client.permission.list({ query: { directory } })
    : rawGet(client, "/permission", directory);
  const permissions =
    permissionList === undefined
      ? undefined
      : await withTimeout(permissionList, timeoutMs, "permission list");
  const questionList = client.question?.list
    ? client.question.list({ query: { directory } })
    : rawGet(client, "/question", directory);
  const questions =
    questionList === undefined
      ? undefined
      : await withTimeout(questionList, timeoutMs, "question list");
  return {
    permissions: permissions === undefined ? undefined : unwrapData(permissions),
    questions: questions === undefined ? undefined : unwrapData(questions),
  };
}

export async function replyPermission(
  client: AgentControlClient,
  requestID: string,
  directory: string,
  reply: string,
  timeoutMs: number,
  sessionID?: string,
  version: PromptApiVersion = 1,
): Promise<void> {
  if (client._client?.post !== undefined) {
    const request =
      version === 2
        ? rawPost(client, {
            url: "/api/session/{sessionID}/permission/{requestID}/reply",
            path: { sessionID: requireSession(sessionID, "permission reply"), requestID },
            query: { directory },
            body: { reply },
          })
        : rawPost(client, {
            url: "/permission/{requestID}/reply",
            path: { requestID },
            query: { directory },
            body: { reply },
          });
    await withTimeout(request, timeoutMs, "permission reply");
    return;
  }
  if (version === 2) {
    throw new Error("plugin client has no raw post operation for v2 permission reply");
  }
  if (client.permission?.reply !== undefined) {
    await withTimeout(
      client.permission.reply({
        path: { requestID },
        query: { directory },
        body: { reply },
      }),
      timeoutMs,
      "permission reply",
    );
    return;
  }
  const sessionPermissionReply = client.permission?.postSessionIdPermissionsPermissionId;
  if (sessionPermissionReply === undefined) {
    throw new Error("plugin client has no permission reply operation");
  }
  if (sessionID === undefined) {
    throw new Error("permission reply requires a session id");
  }
  await withTimeout(
    sessionPermissionReply({
      path: { id: sessionID, permissionID: requestID },
      query: { directory },
      body: { response: reply },
    }),
    timeoutMs,
    "permission reply",
  );
}

function requireSession(sessionID: string | undefined, label: string): string {
  if (sessionID === undefined || sessionID.length === 0) {
    throw new Error(`${label} requires a session id`);
  }
  return sessionID;
}

export async function replyQuestion(
  client: AgentControlClient,
  requestID: string,
  directory: string,
  answers: unknown,
  timeoutMs: number,
  sessionID?: string,
  version: PromptApiVersion = 1,
): Promise<void> {
  if (client._client?.post !== undefined) {
    const request =
      version === 2
        ? rawPost(client, {
            url: "/api/session/{sessionID}/question/{requestID}/reply",
            path: { sessionID: requireSession(sessionID, "question reply"), requestID },
            query: { directory },
            body: { answers },
          })
        : rawPost(client, {
            url: "/question/{requestID}/reply",
            path: { requestID },
            query: { directory },
            body: { answers },
          });
    await withTimeout(request, timeoutMs, "question reply");
    return;
  }
  if (version === 2) {
    throw new Error("plugin client has no raw post operation for v2 question reply");
  }
  if (client.question?.reply !== undefined) {
    await withTimeout(
      client.question.reply({
        path: { requestID },
        query: { directory },
        body: { answers },
      }),
      timeoutMs,
      "question reply",
    );
    return;
  }
  throw new Error("plugin client has no question reply operation");
}

export async function rejectQuestion(
  client: AgentControlClient,
  requestID: string,
  directory: string,
  timeoutMs: number,
  sessionID?: string,
  version: PromptApiVersion = 1,
): Promise<void> {
  if (client._client?.post !== undefined) {
    const request =
      version === 2
        ? rawPost(client, {
            url: "/api/session/{sessionID}/question/{requestID}/reject",
            path: { sessionID: requireSession(sessionID, "question reject"), requestID },
            query: { directory },
          })
        : rawPost(client, {
            url: "/question/{requestID}/reject",
            path: { requestID },
            query: { directory },
          });
    await withTimeout(request, timeoutMs, "question reject");
    return;
  }
  if (version === 2) {
    throw new Error("plugin client has no raw post operation for v2 question reject");
  }
  if (client.question?.reject !== undefined) {
    await withTimeout(
      client.question.reject({
        path: { requestID },
        query: { directory },
      }),
      timeoutMs,
      "question reject",
    );
    return;
  }
  throw new Error("plugin client has no question reject operation");
}

export function errorReason(error: unknown): StopErrorReason {
  return error instanceof StopTimeoutError ? "timeout" : "sdk_error";
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}
