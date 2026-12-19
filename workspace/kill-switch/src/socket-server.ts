import { chmod, lstat, mkdir, unlink } from "node:fs/promises";
import { unlinkSync } from "node:fs";
import net from "node:net";
import { basename, dirname, resolve } from "node:path";
import {
  abortSession,
  closeInstance,
  errorMessage,
  errorReason,
  type KillSwitchClient,
} from "./close.ts";
import { classifyProcessKind, type ProcessKind } from "./process-kind.ts";
import {
  DEFAULT_REQUEST_TIMEOUT_MS,
  MAX_REQUEST_BYTES,
  PROTOCOL_VERSION,
  parseRequest,
  serializeResponse,
  type KillErrorReason,
  type KillOp,
  type KillRequest,
  type KillResponse,
} from "./protocol.ts";

export interface RegisteredInstance {
  directory: string;
  client: KillSwitchClient;
}

export interface KillServerOptions {
  endpoint: string;
  pid: number;
  uid: number;
  requestTimeoutMs?: number;
  closeSignalDelayMs?: number;
  processKind?: ProcessKind;
  now?: () => number;
  signalProcess?: (pid: number, signal: NodeJS.Signals) => void;
  log?: (message: string) => void;
}

export interface HandledRequest {
  response: KillResponse;
  afterSend?: () => void;
}

export interface KillServer {
  readonly endpoint: string;
  register(instance: RegisteredInstance): symbol;
  unregister(token: symbol): boolean;
  instanceCount(): number;
  close(): Promise<void>;
  closeSync(): void;
}

function defaultLog(message: string): void {
  console.error(`[workspace-kill-switch] ${message}`);
}

function errorCode(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

function probeLiveSocket(endpoint: string, timeoutMs: number): Promise<boolean> {
  return new Promise((resolveProbe) => {
    const socket = net.createConnection({ path: endpoint });
    let done = false;
    const finish = (live: boolean): void => {
      if (done) return;
      done = true;
      socket.destroy();
      resolveProbe(live);
    };
    socket.setTimeout(timeoutMs, () => finish(true));
    socket.once("connect", () => finish(true));
    socket.once("error", (error: Error) => {
      const code = errorCode(error);
      finish(code !== "ECONNREFUSED" && code !== "ENOENT");
    });
  });
}

async function prepareEndpoint(options: KillServerOptions, log: (message: string) => void): Promise<void> {
  if (basename(options.endpoint) !== `${options.pid}.sock`) {
    throw new Error("kill-switch socket name must match the process id");
  }
  const directory = dirname(options.endpoint);
  await mkdir(directory, { mode: 0o700, recursive: true });
  const directoryStat = await lstat(directory);
  if (!directoryStat.isDirectory()) {
    throw new Error(`kill-switch socket directory is not a directory: ${directory}`);
  }
  if (directoryStat.uid !== options.uid) {
    throw new Error(`kill-switch socket directory is owned by uid ${directoryStat.uid}`);
  }
  if ((directoryStat.mode & 0o777) !== 0o700) {
    await chmod(directory, 0o700);
  }
  try {
    const existing = await lstat(options.endpoint);
    if (existing.uid !== options.uid) {
      throw new Error(`kill-switch socket is owned by uid ${existing.uid}`);
    }
    if (!existing.isSocket()) {
      throw new Error(`kill-switch endpoint is not a socket: ${options.endpoint}`);
    }
    if (await probeLiveSocket(options.endpoint, 200)) {
      throw new Error(`kill-switch socket is already live: ${options.endpoint}`);
    }
    await unlink(options.endpoint);
    log(`removed stale socket ${options.endpoint}`);
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error;
  }
}

function failure(
  options: KillServerOptions,
  id: string,
  op: KillOp,
  reason: KillErrorReason,
  message: string,
): KillResponse {
  return {
    version: PROTOCOL_VERSION,
    id: id.slice(0, 128),
    ok: false,
    pid: options.pid,
    op,
    stage: op,
    reason,
    message,
  };
}

export async function startKillServer(options: KillServerOptions): Promise<KillServer> {
  const log = options.log ?? defaultLog;
  const timeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const closeSignalDelayMs = options.closeSignalDelayMs ?? 25;
  const signalProcess = options.signalProcess ?? ((pid, signal) => process.kill(pid, signal));
  const now = options.now ?? Date.now;
  const processKind = options.processKind ?? classifyProcessKind();
  const instances = new Map<symbol, RegisteredInstance>();
  const sockets = new Set<net.Socket>();

  await prepareEndpoint(options, log);

  function findInstance(directory: string): RegisteredInstance | undefined {
    for (const instance of instances.values()) {
      if (instance.directory === directory) return instance;
    }
    return undefined;
  }

  async function handleRequest(request: KillRequest): Promise<HandledRequest> {
    const base = {
      version: PROTOCOL_VERSION,
      id: request.id,
      pid: options.pid,
      op: request.op,
      stage: request.op,
    };
    if (request.op === "ping") {
      return { response: { ...base, ok: true } };
    }
    const directory = resolve(request.directory);
    const instance = findInstance(directory);
    if (instance === undefined) {
      return {
        response: {
          ...base,
          ok: false,
          reason: "not_registered",
          message: "no live plugin instance is registered for the directory",
        },
      };
    }
    if (request.op === "abort") {
      try {
        await abortSession(instance.client, request.sessionID, directory, timeoutMs);
        log(`abort ok pid=${options.pid} session=${request.sessionID}`);
        return { response: { ...base, ok: true } };
      } catch (error) {
        const reason = errorReason(error);
        const message = errorMessage(error);
        log(`abort failed pid=${options.pid} session=${request.sessionID} reason=${reason}`);
        return { response: { ...base, ok: false, reason, message } };
      }
    }
    try {
      await closeInstance(instance.client, request.sessionID, directory, timeoutMs, now);
    } catch (error) {
      const reason = errorReason(error);
      const message = errorMessage(error);
      log(`close failed pid=${options.pid} session=${request.sessionID} reason=${reason}`);
      return { response: { ...base, ok: false, reason, message } };
    }
    if (processKind !== "tui") {
      log(`close disposed instance pid=${options.pid} processClosed=false`);
      return { response: { ...base, ok: true, processClosed: false } };
    }
    log(`close ok pid=${options.pid} processClosed=true`);
    return {
      response: { ...base, ok: true, processClosed: true },
      afterSend: () => {
        try {
          signalProcess(options.pid, "SIGHUP");
        } catch (error) {
          log(`close signal failed pid=${options.pid}: ${errorMessage(error)}`);
        }
      },
    };
  }

  const server = net.createServer({ allowHalfOpen: true }, (socket) => {
    sockets.add(socket);
    let buffer = Buffer.alloc(0);
    let settled = false;
    let requestSeen = false;

    const finish = (response: KillResponse, afterSend?: () => void): void => {
      if (settled) return;
      settled = true;
      socket.setTimeout(0);
      const encoded = serializeResponse(response);
      socket.end(encoded, () => {
        if (afterSend === undefined) return;
        const timer = setTimeout(afterSend, closeSignalDelayMs);
        timer.unref();
      });
    };

    socket.setTimeout(timeoutMs, () => {
      finish(failure(options, "", "ping", "timeout", "request timed out"));
    });

    socket.on("data", async (chunk: Buffer) => {
      if (settled) return;
      buffer = Buffer.concat([buffer, chunk]);
      const newlineIndex = buffer.indexOf(0x0a);
      if (newlineIndex === -1) {
        if (buffer.length > MAX_REQUEST_BYTES) {
          finish(failure(options, "", "ping", "too_large", "request exceeds size limit"));
        }
        return;
      }
      const payload = buffer.subarray(0, newlineIndex);
      const remainder = buffer.subarray(newlineIndex + 1);
      if (payload.length > MAX_REQUEST_BYTES) {
        finish(failure(options, "", "ping", "too_large", "request exceeds size limit"));
        return;
      }
      if (remainder.toString("utf8").trim().length > 0) {
        finish(failure(options, "", "ping", "invalid_request", "request must contain one JSON line"));
        return;
      }
      requestSeen = true;
      buffer = Buffer.alloc(0);
      const parsed = parseRequest(payload.toString("utf8"));
      if (!parsed.ok) {
        finish(failure(options, parsed.id, parsed.op, parsed.reason, parsed.message));
        return;
      }
      try {
        const handled = await handleRequest(parsed.request);
        finish(handled.response, handled.afterSend);
      } catch (error: unknown) {
        finish(
          failure(
            options,
            parsed.request.id,
            parsed.request.op,
            errorReason(error),
            errorMessage(error),
          ),
        );
      }
    });

    socket.on("end", () => {
      if (!settled && !requestSeen && buffer.length > 0) {
        finish(failure(options, "", "ping", "invalid_request", "request is incomplete"));
      }
    });
    socket.on("error", () => {
      settled = true;
      socket.destroy();
    });
    socket.on("close", () => {
      sockets.delete(socket);
    });
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(options.endpoint, () => {
      server.off("error", rejectListen);
      resolveListen();
    });
  });
  await chmod(options.endpoint, 0o600);
  log(`listening pid=${options.pid} endpoint=${options.endpoint}`);

  let closing: Promise<void> | undefined;
  const close = (): Promise<void> => {
    if (closing !== undefined) return closing;
    closing = new Promise<void>((resolveClose) => {
      for (const socket of sockets) socket.destroy();
      sockets.clear();
      server.close(async () => {
        try {
          await unlink(options.endpoint);
        } catch (error: unknown) {
          if (errorCode(error) !== "ENOENT") log(`socket unlink failed: ${errorMessage(error)}`);
        } finally {
          log(`stopped pid=${options.pid} endpoint=${options.endpoint}`);
          resolveClose();
        }
      });
    });
    return closing;
  };

  const closeSync = (): void => {
    for (const socket of sockets) socket.destroy();
    sockets.clear();
    server.close();
    try {
      unlinkSync(options.endpoint);
    } catch (error) {
      if (errorCode(error) !== "ENOENT") log(`socket unlink failed: ${errorMessage(error)}`);
    }
  };

  return {
    endpoint: options.endpoint,
    register(instance) {
      const token = Symbol(instance.directory);
      instances.set(token, { directory: resolve(instance.directory), client: instance.client });
      return token;
    },
    unregister(token) {
      return instances.delete(token);
    },
    instanceCount() {
      return instances.size;
    },
    close,
    closeSync,
  };
}
