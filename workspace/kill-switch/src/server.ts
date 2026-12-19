import { isAbsolute, resolve } from "node:path";
import type { KillSwitchClient } from "./close.ts";
import { classifyProcessKind } from "./process-kind.ts";
import { currentUid, socketPathForPid } from "./socket-path.ts";
import { startKillServer, type KillServer } from "./socket-server.ts";

export interface KillSwitchInput {
  directory: string;
  client: KillSwitchClient;
}

export interface KillSwitchHooks {
  dispose: () => Promise<void>;
}

interface SharedState {
  server: KillServer;
  refs: number;
  exitHandler: () => void;
}

interface GlobalSlot {
  state?: SharedState;
  starting?: Promise<SharedState>;
  closing?: Promise<void>;
}

const GLOBAL_KEY = Symbol.for("workspace.opencode.kill-switch");

function globalSlot(): GlobalSlot {
  const existing = Reflect.get(globalThis, GLOBAL_KEY);
  if (typeof existing === "object" && existing !== null) {
    return existing as GlobalSlot;
  }
  const slot: GlobalSlot = {};
  Reflect.set(globalThis, GLOBAL_KEY, slot);
  return slot;
}

function defaultLog(message: string): void {
  console.error(`[workspace-kill-switch] ${message}`);
}

async function startProcessServer(): Promise<SharedState> {
  const pid = process.pid;
  const uid = currentUid();
  const endpoint = socketPathForPid(pid);
  const server = await startKillServer({
    endpoint,
    pid,
    uid,
    processKind: classifyProcessKind(),
    signalProcess: (target, signal) => {
      if (target !== process.pid) {
        throw new Error(`refusing to signal unexpected process ${target}`);
      }
      process.kill(target, signal);
    },
    log: defaultLog,
  });
  const exitHandler = (): void => {
    server.closeSync();
  };
  process.on("exit", exitHandler);
  return { server, refs: 0, exitHandler };
}

async function getSharedState(): Promise<SharedState> {
  const slot = globalSlot();
  if (slot.state !== undefined) return slot.state;
  if (slot.starting === undefined) {
    const prior = slot.closing ?? Promise.resolve();
    slot.starting = prior
      .then(() => startProcessServer())
      .then((state) => {
        if (slot.state === undefined) slot.state = state;
        slot.starting = undefined;
        return slot.state;
      })
      .catch((error: unknown) => {
        slot.starting = undefined;
        throw error;
      });
  }
  return slot.starting;
}

async function registerInstance(input: KillSwitchInput): Promise<KillSwitchHooks> {
  if (!isAbsolute(input.directory)) {
    throw new Error(`kill-switch requires an absolute directory: ${input.directory}`);
  }
  const directory = resolve(input.directory);
  const state = await getSharedState();
  const token = state.server.register({ directory, client: input.client });
  state.refs += 1;
  let disposed = false;
  return {
    dispose: async () => {
      if (disposed) return;
      disposed = true;
      state.server.unregister(token);
      state.refs -= 1;
      if (state.refs > 0) return;
      process.off("exit", state.exitHandler);
      const slot = globalSlot();
      if (slot.state === state) slot.state = undefined;
      const closePromise = state.server.close().finally(() => {
        if (slot.closing === closePromise) slot.closing = undefined;
      });
      slot.closing = closePromise;
      await closePromise;
    },
  };
}

export default {
  id: "workspace-kill-switch",
  server: registerInstance,
};
