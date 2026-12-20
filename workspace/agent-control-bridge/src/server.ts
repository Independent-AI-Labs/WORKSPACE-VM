import { dirname, isAbsolute, resolve } from "node:path";
import type { AgentControlClient } from "./actions.ts";
import { ActivityStore } from "./activity-state.ts";
import { createPluginLog } from "./plugin-log.ts";
import { classifyProcessKind } from "./process-kind.ts";
import { PromptStore } from "./prompt-state.ts";
import { currentUid, socketPathForPid } from "./stop-path.ts";
import { startStopServer, type StopServer } from "./stop-server.ts";

export interface AgentControlInput {
  directory: string;
  client: AgentControlClient;
}

export interface AgentControlEvent {
  event?: { type?: unknown; properties?: unknown };
  type?: unknown;
  properties?: unknown;
}

export interface AgentControlHooks {
  dispose: () => Promise<void>;
  event: (incoming: AgentControlEvent) => void;
}

interface SharedState {
  server: StopServer;
  prompts: PromptStore;
  activity: ActivityStore;
  refs: number;
  exitHandler: () => void;
}

interface GlobalSlot {
  state?: SharedState;
  starting?: Promise<SharedState>;
  closing?: Promise<void>;
}

const GLOBAL_KEY = Symbol.for("workspace.opencode.agent-control-bridge");

function globalSlot(): GlobalSlot {
  const existing = Reflect.get(globalThis, GLOBAL_KEY);
  if (typeof existing === "object" && existing !== null) {
    return existing as GlobalSlot;
  }
  const slot: GlobalSlot = {};
  Reflect.set(globalThis, GLOBAL_KEY, slot);
  return slot;
}

async function startProcessServer(): Promise<SharedState> {
  const pid = process.pid;
  const uid = currentUid();
  const endpoint = socketPathForPid(pid);
  const pluginLog = createPluginLog(dirname(endpoint));
  const prompts = new PromptStore();
  const activity = new ActivityStore();
  const server = await startStopServer({
    endpoint,
    pid,
    uid,
    processKind: classifyProcessKind(),
    prompts,
    activity,
    signalProcess: (target, signal) => {
      if (target !== process.pid) {
        throw new Error(`refusing to signal unexpected process ${target}`);
      }
      process.kill(target, signal);
    },
    log: pluginLog.log,
  });
  pluginLog.check();
  const exitHandler = (): void => {
    server.closeSync();
  };
  process.on("exit", exitHandler);
  return { server, prompts, activity, refs: 0, exitHandler };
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

async function registerInstance(input: AgentControlInput): Promise<AgentControlHooks> {
  if (!isAbsolute(input.directory)) {
    throw new Error(`agent-control-bridge requires an absolute directory: ${input.directory}`);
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
      state.prompts.clearDirectory(directory);
      state.activity.clearDirectory(directory);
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
    event: (incoming) => {
      const event = incoming.event ?? incoming;
      if (typeof event.type !== "string") return;
      state.activity.recordEvent(directory, { type: event.type, properties: event.properties });
      state.prompts.recordEvent(directory, { type: event.type, properties: event.properties });
    },
  };
}

export default {
  id: "workspace-agent-control-bridge",
  server: registerInstance,
};
