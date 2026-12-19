import type { KillErrorReason } from "./protocol.ts";

export interface KillSwitchClient {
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
}

export class KillTimeoutError extends Error {
  readonly reason: KillErrorReason = "timeout";

  constructor(message: string) {
    super(message);
    this.name = "KillTimeoutError";
  }
}

export function remainingMs(deadline: number, now: () => number = Date.now): number {
  return deadline - now();
}

export function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  if (timeoutMs <= 0) {
    return Promise.reject(new KillTimeoutError(`${label} timed out`));
  }
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new KillTimeoutError(`${label} timed out`));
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

export async function abortSession(
  client: KillSwitchClient,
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
  client: KillSwitchClient,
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
  client: KillSwitchClient,
  sessionID: string,
  directory: string,
  timeoutMs: number,
  now: () => number = Date.now,
): Promise<void> {
  const deadline = now() + timeoutMs;
  const abortBudget = Math.min(750, Math.max(1, remainingMs(deadline, now)));
  try {
    await abortSession(client, sessionID, directory, abortBudget);
  } catch {
    console.error("[workspace-kill-switch] close abort attempt did not complete");
  }
  const disposeBudget = Math.max(1, remainingMs(deadline, now));
  await disposeInstance(client, directory, disposeBudget);
}

export function errorReason(error: unknown): KillErrorReason {
  return error instanceof KillTimeoutError ? "timeout" : "sdk_error";
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}
