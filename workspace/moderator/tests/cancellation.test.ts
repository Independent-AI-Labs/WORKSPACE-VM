import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModeratorAdapter, type ModeratorClient } from "../src/adapter.ts";
import { persistState, sessionDirectory } from "../src/audit.ts";
import { createInitialState } from "../src/fsm.ts";
import { DEFAULT_MODERATOR_CONFIG } from "../src/moderator-config.ts";
import { ESCALATION_LIMIT, type MessageFact } from "../src/types.ts";

function history(response: string): MessageFact[] {
  return [
    { info: { id: "u1", role: "user", time: { created: 1 } }, parts: [{ type: "text", text: "finish the task" }] },
    { info: { id: "a1", role: "assistant", parentID: "u1", finish: "stop", time: { created: 2 } }, parts: [{ type: "text", text: response }] },
  ];
}

function harness(messages: MessageFact[]) {
  const traces: string[] = [];
  const continuationParts: string[] = [];
  let promptCalls = 0;
  let promptAsyncCalls = 0;
  const client = {
    session: {
      async prompt(input: { body: Record<string, unknown> }) {
        promptCalls += 1;
        const parts = input.body.parts as Array<{ text?: string }>;
        traces.push(parts[0]?.text ?? "");
        return { data: { info: { id: `m${promptCalls}` } } };
      },
      async promptAsync(input: { body: Record<string, unknown> }) {
        promptAsyncCalls += 1;
        const parts = input.body.parts as Array<{ text?: string }>;
        for (const part of parts) continuationParts.push(part.text ?? "");
        return { data: { info: { id: `c${promptAsyncCalls}` } } };
      },
      async messages() { return { data: messages }; },
      async get() { return { data: { directory: "/", agent: "build", model: { id: "m", providerID: "p" } } }; },
      async todo() { return { data: [] }; },
      async revert() { return { data: {} }; },
      async unrevert() { return { data: {} }; },
    },
    tui: { async showToast() { return {}; } },
  } as ModeratorClient;
  return {
    client,
    traces,
    continuationParts,
    get promptCalls() { return promptCalls; },
    get promptAsyncCalls() { return promptAsyncCalls; },
  };
}

async function delay(ms: number): Promise<void> {
  await new Promise((resolve) => { setTimeout(resolve, ms); });
}

async function until(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error("condition not met in time");
    await delay(20);
  }
}

async function withState<T>(run: () => Promise<T>): Promise<T> {
  const root = await mkdtemp(join(tmpdir(), "moderator-cancel-"));
  const oldState = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = join(root, "state");
  try {
    return await run();
  } finally {
    if (oldState === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = oldState;
    await rm(root, { recursive: true, force: true });
  }
}

test("user abort cancels in-flight classification and the next cycle resumes", async () => {
  await withState(async () => {
    const messages = history("done");
    const value = harness(messages);
    let generateCalls = 0;
    let release: (() => void) | undefined;
    const generate = async () => {
      generateCalls += 1;
      if (generateCalls === 1) {
        return await new Promise<{ toolInput: Record<string, string> }>((resolve) => {
          release = () => resolve({ toolInput: { decision: "AGENT_CONTINUING", reason: "WORK_REMAINS" } });
        });
      }
      return { toolInput: { decision: "AGENT_COMPLETE", reason: "WORK_COMPLETE" } };
    };
    const adapter = createModeratorAdapter({ client: value.client, generate }, [{ providerID: "p", modelID: "m" }]);
    adapter.event({ type: "session.status", properties: { sessionID: "s1", status: { type: "busy" } } });
    adapter.event({ type: "session.status", properties: { sessionID: "s1", status: { type: "idle" } } });
    await until(() => generateCalls === 1);
    adapter.event({
      type: "message.updated",
      properties: { info: { sessionID: "s1", role: "assistant", error: { name: "MessageAbortedError" } } },
    });
    release?.();
    await delay(100);
    assert.equal(value.promptCalls, 0);
    assert.equal(value.promptAsyncCalls, 0);
    assert.equal(value.traces.length, 0);
    messages.push(
      { info: { id: "u2", role: "user", parentID: "a1", time: { created: 3 } }, parts: [{ type: "text", text: "next task" }] },
      { info: { id: "a2", role: "assistant", parentID: "u2", finish: "stop", time: { created: 4 } }, parts: [{ type: "text", text: "done again" }] },
    );
    adapter.event({ type: "session.status", properties: { sessionID: "s1", status: { type: "busy" } } });
    adapter.event({ type: "session.status", properties: { sessionID: "s1", status: { type: "idle" } } });
    await until(() => value.traces.length === 1);
    assert.equal(generateCalls, 2);
    assert.equal(value.promptAsyncCalls, 0);
    assert.equal(value.traces[0]?.includes("Classifier Decision (m)"), true);
  });
});

test("idle after a persisted MessageAbortedError does not classify an older assistant", async () => {
  await withState(async () => {
    const messages = history("done");
    messages.push(
      { info: { id: "u2", role: "user", parentID: "a1", time: { created: 3 } }, parts: [{ type: "text", text: "cancel me" }] },
      {
        info: { id: "a2", role: "assistant", parentID: "u2", time: { created: 4 }, error: { name: "MessageAbortedError" } },
        parts: [{ type: "text", text: "" }],
      },
    );
    const value = harness(messages);
    let generateCalls = 0;
    const adapter = createModeratorAdapter({
      client: value.client,
      generate: async () => {
        generateCalls += 1;
        return { toolInput: { decision: "AGENT_COMPLETE", reason: "WORK_COMPLETE" } };
      },
    }, [{ providerID: "p", modelID: "m" }]);
    adapter.event({ type: "session.status", properties: { sessionID: "s1", status: { type: "busy" } } });
    adapter.event({ type: "session.status", properties: { sessionID: "s1", status: { type: "idle" } } });
    await delay(150);
    assert.equal(generateCalls, 0);
    assert.equal(value.promptCalls, 0);
    assert.equal(value.promptAsyncCalls, 0);
  });
});

test("user abort cancels in-flight Task Alignment", async () => {
  await withState(async () => {
    await persistState(sessionDirectory("s1"), {
      ...createInitialState(),
      realUserCycleID: "u1",
      consecutiveNoProgressCount: ESCALATION_LIMIT - 1,
    });
    const value = harness(history("still stalled"));
    let calls = 0;
    let release: (() => void) | undefined;
    const adapter = createModeratorAdapter({
      client: value.client,
      generate: async () => ({ toolInput: { decision: "AGENT_STALLED", reason: "NO_PROGRESS" } }),
      generateTools: async () => {
        calls += 1;
        return await new Promise((resolve) => {
          release = () => resolve({
            text: "",
            toolCalls: [{ id: "align_1", name: "task_alignment", input: { action: "prompt_agent", feedback: "Keep going." } }],
          });
        });
      },
    }, [{ providerID: "p", modelID: "m" }]);
    adapter.event({ type: "session.status", properties: { sessionID: "s1", status: { type: "busy" } } });
    await delay(50);
    adapter.event({ type: "session.status", properties: { sessionID: "s1", status: { type: "idle" } } });
    await until(() => calls === 1);
    adapter.event({
      type: "message.updated",
      properties: { info: { sessionID: "s1", role: "assistant", error: { name: "MessageAbortedError" } } },
    });
    release?.();
    await delay(150);
    assert.equal(value.promptCalls, 0);
    assert.equal(value.promptAsyncCalls, 0);
    assert.equal(value.traces.length, 0);
    assert.equal(value.continuationParts.length, 0);
  });
});

test("user abort during continuation prevents promptAsync", async () => {
  await withState(async () => {
    const messages = history("more work remains");
    const value = harness(messages);
    const baseMessages = value.client.session.messages;
    let calls = 0;
    let release: (() => void) | undefined;
    value.client.session.messages = async (input) => {
      calls += 1;
      if (calls === 4) {
        await new Promise<void>((resolve) => { release = resolve; });
      }
      return baseMessages(input);
    };
    const adapter = createModeratorAdapter({
      client: value.client,
      generate: async () => ({ toolInput: { decision: "AGENT_CONTINUING", reason: "WORK_REMAINS" } }),
    }, [{ providerID: "p", modelID: "m" }]);
    adapter.event({ type: "session.status", properties: { sessionID: "s1", status: { type: "busy" } } });
    adapter.event({ type: "session.status", properties: { sessionID: "s1", status: { type: "idle" } } });
    await until(() => calls >= 4);
    adapter.event({
      type: "session.error",
      properties: { sessionID: "s1", error: { name: "MessageAbortedError" } },
    });
    release?.();
    await delay(150);
    assert.equal(value.promptAsyncCalls, 0);
    assert.equal(value.promptCalls, 0);
    assert.equal(value.traces.length, 0);
    assert.equal(value.continuationParts.length, 0);
  });
});

test("hung session load times out and the next cycle still classifies", async () => {
  await withState(async () => {
    const messages = history("done");
    const value = harness(messages);
    const baseMessages = value.client.session.messages;
    let hang = true;
    value.client.session.messages = async (input) => {
      if (hang) await new Promise<void>(() => {});
      return baseMessages(input);
    };
    const config = {
      ...DEFAULT_MODERATOR_CONFIG,
      timeouts: { ...DEFAULT_MODERATOR_CONFIG.timeouts, classifierMs: 20 },
    };
    const adapter = createModeratorAdapter({
      client: value.client,
      generate: async () => ({ toolInput: { decision: "AGENT_COMPLETE", reason: "WORK_COMPLETE" } }),
    }, [{ providerID: "p", modelID: "m" }], config);
    adapter.event({ type: "session.status", properties: { sessionID: "s1", status: { type: "busy" } } });
    adapter.event({ type: "session.status", properties: { sessionID: "s1", status: { type: "idle" } } });
    await delay(200);
    const log = await readFile(join(sessionDirectory("s1"), "decisions.jsonl"), "utf8");
    assert.equal(log.includes("moderator session load timed out"), true);
    assert.equal(value.traces.length, 0);
    hang = false;
    adapter.event({ type: "session.status", properties: { sessionID: "s1", status: { type: "busy" } } });
    adapter.event({ type: "session.status", properties: { sessionID: "s1", status: { type: "idle" } } });
    await until(() => value.traces.length === 1);
    assert.equal(value.traces[0]?.includes("Classifier Decision (m)"), true);
  });
});

test("cancellation during context load is recorded and the next cycle classifies", async () => {
  await withState(async () => {
    const messages = history("done");
    const value = harness(messages);
    const baseMessages = value.client.session.messages;
    let release: (() => void) | undefined;
    let hang = true;
    value.client.session.messages = async (input) => {
      if (hang) {
        hang = false;
        await new Promise<void>((resolve) => { release = resolve; });
      }
      return baseMessages(input);
    };
    const adapter = createModeratorAdapter({
      client: value.client,
      generate: async () => ({ toolInput: { decision: "AGENT_COMPLETE", reason: "WORK_COMPLETE" } }),
    }, [{ providerID: "p", modelID: "m" }]);
    adapter.event({ type: "session.status", properties: { sessionID: "s1", status: { type: "busy" } } });
    adapter.event({ type: "session.status", properties: { sessionID: "s1", status: { type: "idle" } } });
    await until(() => release !== undefined);
    adapter.event({
      type: "message.updated",
      properties: { info: { sessionID: "s1", role: "assistant", error: { name: "MessageAbortedError" } } },
    });
    release?.();
    await delay(150);
    const log = await readFile(join(sessionDirectory("s1"), "decisions.jsonl"), "utf8");
    assert.equal(log.includes('"event":"CANCELLED"'), true);
    assert.equal(value.promptCalls, 0);
    assert.equal(value.traces.length, 0);
    adapter.event({ type: "session.status", properties: { sessionID: "s1", status: { type: "busy" } } });
    adapter.event({ type: "session.status", properties: { sessionID: "s1", status: { type: "idle" } } });
    await until(() => value.traces.length === 1);
    assert.equal(value.traces[0]?.includes("Classifier Decision (m)"), true);
  });
});
