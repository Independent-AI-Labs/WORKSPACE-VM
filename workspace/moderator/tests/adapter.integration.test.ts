import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModeratorAdapter, type ModeratorClient } from "../src/adapter.ts";
import { buildCaseState } from "../src/context.ts";
import { CLASSIFIER_SYSTEM_PROMPT } from "../src/prompt.ts";
import type { MessageFact } from "../src/types.ts";

function history(response: string, agent = "build"): MessageFact[] {
  return [
    { info: { id: "u1", role: "user", time: { created: 1 } }, parts: [{ type: "text", text: "finish the task" }] },
    { info: { id: "a1", role: "assistant", parentID: "u1", finish: "stop", time: { created: 2 }, agent }, parts: [{ type: "text", text: response }] },
  ];
}

interface Memory {
  client: ModeratorClient;
  traces: string[];
  continuations: number;
  continuationParts: string[];
  toasts: string[];
}

function memory(
  response: string,
  decision: string,
  reason: string,
  agent = "build",
  todos: Array<{ status?: string; content?: string }> = [],
): Memory & { generate: (call: unknown) => Promise<{ toolInput: Record<string, string> }> } {
  const traces: string[] = [];
  const toasts: string[] = [];
  const continuationParts: string[] = [];
  let continuations = 0;
  let revertMessageID: string | undefined;
  const messages = history(response, agent);
  const client = {
    session: {
      async prompt(input: { path: { id: string }; body: Record<string, unknown> }) {
        const parts = input.body.parts as Array<{ text?: string }>;
        traces.push(parts[0]?.text ?? "");
        return { data: { info: { id: `m${traces.length}` } } };
      },
      async promptAsync(input: { body: Record<string, unknown> }) {
        continuations += 1;
        const parts = input.body.parts as Array<{ text?: string }>;
        for (const part of parts) continuationParts.push(part.text ?? "");
        return { data: { info: { id: "c1" } } };
      },
      async messages() { return { data: messages }; },
      async get() { return { data: revertMessageID === undefined ? {} : { revert: { messageID: revertMessageID } } }; },
      async todo() { return { data: todos }; },
      async revert(input: { body: { messageID: string } }) {
        revertMessageID = input.body.messageID;
        return {};
      },
    },
    tui: {
      async showToast(input: { body: Record<string, unknown> }) {
        toasts.push(String(input.body.message ?? ""));
        return {};
      },
    },
  } as ModeratorClient;
  return {
    client,
    traces,
    toasts,
    continuationParts,
    get continuations() { return continuations; },
    generate: async () => ({ toolInput: { decision, reason } }),
  };
}

async function run(memoryValue: Memory & { generate: (call: unknown) => Promise<{ toolInput: Record<string, string> }> }, again = false): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "moderator-test-"));
  process.env.XDG_STATE_HOME = join(root, "state");
  process.env.XDG_CONFIG_HOME = join(root, "config");
  const adapter = createModeratorAdapter({ client: memoryValue.client, generate: memoryValue.generate }, [{ providerID: "p", modelID: "m" }]);
  adapter.event({ type: "session.status", properties: { sessionID: "s1", status: { type: "busy" } } });
  adapter.event({ type: "session.status", properties: { sessionID: "s1", status: { type: "idle" } } });
  await new Promise((resolve) => { setTimeout(resolve, 150); });
  if (!again) return;
  adapter.event({ type: "session.status", properties: { sessionID: "s1", status: { type: "busy" } } });
  adapter.event({ type: "session.status", properties: { sessionID: "s1", status: { type: "idle" } } });
  await new Promise((resolve) => { setTimeout(resolve, 150); });
}

test("complete response writes a trace and stops", async () => {
  const value = memory("done", "AGENT_COMPLETE", "WORK_COMPLETE");
  await run(value);
  assert.equal(value.traces.length, 1);
  assert.equal(value.traces[0]?.includes("\n\nClassifier Decision (m)"), true);
  assert.equal(value.continuations, 0);
});

test("busy cancels an in-flight classification", async () => {
  const value = memory("done", "AGENT_COMPLETE", "WORK_COMPLETE");
  let release: (() => void) | undefined;
  value.generate = async () => new Promise((resolve) => {
    release = () => resolve({ toolInput: { decision: "AGENT_COMPLETE", reason: "WORK_COMPLETE" } });
  });
  const root = await mkdtemp(join(tmpdir(), "moderator-test-"));
  process.env.XDG_STATE_HOME = join(root, "state");
  process.env.XDG_CONFIG_HOME = join(root, "config");
  const adapter = createModeratorAdapter({ client: value.client, generate: value.generate }, [{ providerID: "p", modelID: "m" }]);
  adapter.event({ type: "session.status", properties: { sessionID: "s1", status: { type: "busy" } } });
  adapter.event({ type: "session.status", properties: { sessionID: "s1", status: { type: "idle" } } });
  await new Promise((resolve) => { setTimeout(resolve, 20); });
  adapter.event({ type: "session.status", properties: { sessionID: "s1", status: { type: "busy" } } });
  release?.();
  await new Promise((resolve) => { setTimeout(resolve, 100); });
  assert.equal(value.traces.length, 0);
  assert.equal(value.continuations, 0);
});

test("unfinished response continues", async () => {
  const value = memory("more work remains", "AGENT_CONTINUING", "WORK_REMAINS");
  await run(value);
  assert.equal(value.continuations, 1);
  assert.equal(value.traces.length, 1);
});

test("work-remains continuation and trace include the current todo list", async () => {
  const todos = [
    { status: "in_progress", content: "Step one" },
    { status: "pending", content: "Step two" },
  ];
  const value = memory("more work remains", "AGENT_CONTINUING", "WORK_REMAINS", "build", todos);
  await run(value);
  assert.equal(value.continuations, 1);
  assert.equal(value.traces[0]?.includes("Current todo list:"), true);
  assert.equal(value.traces[0]?.includes("- [~] Step one"), true);
  assert.equal(value.continuationParts.includes("Current todo list:\n- [~] Step one\n- [ ] Step two"), true);
});

test("complete and empty-todo rulings omit the todo list", async () => {
  const complete = memory("done", "AGENT_COMPLETE", "WORK_COMPLETE", "build", [{ status: "pending", content: "Step one" }]);
  await run(complete);
  assert.equal(complete.traces[0]?.includes("Current todo list:"), false);
  const continuing = memory("more work remains", "AGENT_CONTINUING", "WORK_REMAINS");
  await run(continuing);
  assert.equal(continuing.traces[0]?.includes("Current todo list:"), false);
  assert.equal(continuing.continuationParts.some((text) => text.includes("Current todo list:")), false);
});

test("answer mode continuation uses the answer directive", async () => {
  const value = memory("I could not find an answer.", "AGENT_STALLED", "NO_PROGRESS", "answer");
  await run(value);
  assert.equal(value.continuations, 1);
  assert.equal(value.continuationParts.some((text) => text.includes("answer the user's question")), true);
  assert.equal(value.continuationParts.some((text) => text.includes("Continue the unfinished work")), false);
  assert.equal(value.traces[0]?.includes("do not perform implementation work"), true);
});

test("build mode continuation keeps the work directive", async () => {
  const value = memory("more work remains", "AGENT_CONTINUING", "WORK_REMAINS", "build");
  await run(value);
  assert.equal(value.continuations, 1);
  assert.equal(value.continuationParts.some((text) => text.includes("Continue the unfinished work")), true);
  assert.equal(value.traces[0]?.includes("work appears unfinished"), true);
});

test("a second idle for the same assistant does not classify again", async () => {
  const value = memory("done", "AGENT_COMPLETE", "WORK_COMPLETE");
  await run(value, true);
  assert.equal(value.traces.length, 1);
  assert.equal(value.continuations, 0);
});

test("root block writes the operator line and does not continue", async () => {
  const value = memory("```bash\nsudo reboot\n```", "AGENT_CONTINUING", "WORK_REMAINS");
  await run(value);
  assert.equal(value.continuations, 0);
  assert.equal(value.traces[0]?.includes("operator action required"), true);
});

test("replay reverts the moderator trace before classifying", async () => {
  const value = memory("Work remains.", "AGENT_CONTINUING", "WORK_REMAINS");
  const messages = value.client.session.messages as () => Promise<{ data: MessageFact[] }>;
  const history = (await messages()).data;
  history.push({ info: { id: "note", role: "user" }, parts: [{ type: "text", text: "⚠️ Automated Moderation: old ruling" }] });
  let reverted = "";
  value.client.session.revert = async (input: { body: { messageID: string } }) => {
    reverted = input.body.messageID;
    return {};
  };
  const root = await mkdtemp(join(tmpdir(), "moderator-test-"));
  process.env.XDG_STATE_HOME = join(root, "state");
  const adapter = createModeratorAdapter({ client: value.client, generate: value.generate }, [{ providerID: "p", modelID: "m" }]);
  await adapter.replay("s1", false);
  await new Promise((resolve) => { setTimeout(resolve, 150); });
  assert.equal(reverted, "note");
  assert.equal(value.continuations, 1);
});

async function until(predicate: () => boolean, timeoutMs = 15000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error("toast condition not met in time");
    await new Promise((resolve) => { setTimeout(resolve, 50); });
  }
}

test("context exhaustion shows retry toasts and fails closed", async () => {
  const value = memory("done", "AGENT_COMPLETE", "WORK_COMPLETE");
  process.env.MODERATOR_CTX = "1";
  await run(value);
  delete process.env.MODERATOR_CTX;
  await until(() => value.toasts.filter((text) => text.includes("retrying with")).length === 2);
  const retries = value.toasts.filter((text) => text.includes("retrying with"));
  assert.equal(retries[0]?.includes("attempt 2/3"), true);
  assert.equal(retries[1]?.includes("attempt 3/3"), true);
  assert.equal(value.traces.length, 1);
  assert.equal(value.traces[0]?.includes("moderator context is"), true);
  assert.equal(value.continuations, 0);
});

test("context retry at doubled budget completes with a status toast", async () => {
  const caseText = buildCaseState({ todos: [], previousResponse: "done", userMessages: ["finish the task"], toolActivity: [], agentMode: "build" }, 1_000_000);
  const tokens = Math.ceil((CLASSIFIER_SYSTEM_PROMPT.length + 1 + caseText.length) / 4);
  const value = memory("done", "AGENT_COMPLETE", "WORK_COMPLETE");
  process.env.MODERATOR_CTX = String(tokens - 1);
  await run(value);
  delete process.env.MODERATOR_CTX;
  await until(() => value.toasts.some((text) => text.includes("retrying with")));
  const retries = value.toasts.filter((text) => text.includes("retrying with"));
  assert.equal(retries.length, 1);
  assert.equal(retries[0]?.includes("attempt 2/3"), true);
  assert.equal(value.traces.length, 1);
  assert.equal(value.traces[0]?.includes("Classifier Decision (m)"), true);
  assert.equal(value.continuations, 0);
  assert.equal(value.toasts.some((text) => text.includes("MODERATOR_CTX")), false);
});

test("replay ignores reverted messages and re-judges the visible assistant", async () => {
  const value = memory("done", "AGENT_COMPLETE", "WORK_COMPLETE");
  const store = value.client.session.messages as () => Promise<{ data: MessageFact[] }>;
  const list = (await store()).data;
  list.push({ info: { id: "note", role: "user", parentID: "a1" }, parts: [{ type: "text", text: "⚠️ Automated Moderation: old ruling", synthetic: true, metadata: { moderation: true } }] });
  list.push({ info: { id: "zz", role: "assistant", parentID: "note" }, parts: [{ type: "text", text: "" }] });
  value.client.session.get = async () => ({ data: { revert: { messageID: "note" } } });
  const root = await mkdtemp(join(tmpdir(), "moderator-test-"));
  process.env.XDG_STATE_HOME = join(root, "state");
  const adapter = createModeratorAdapter({ client: value.client, generate: value.generate }, [{ providerID: "p", modelID: "m" }]);
  await adapter.replay("s2", false);
  await new Promise((resolve) => { setTimeout(resolve, 150); });
  assert.equal(value.traces.length, 1);
  assert.equal(value.traces[0]?.includes("Classifier Decision (m)"), true);
  assert.equal(value.continuations, 0);
});

test("replay judges the newest terminal assistant when a newer response is unfinished", async () => {
  const value = memory("done", "AGENT_COMPLETE", "WORK_COMPLETE");
  const store = value.client.session.messages as () => Promise<{ data: MessageFact[] }>;
  const list = (await store()).data;
  list.push({ info: { id: "zz", role: "assistant", parentID: "a1", time: { created: 3 } }, parts: [{ type: "text", text: "" }] });
  const root = await mkdtemp(join(tmpdir(), "moderator-test-"));
  process.env.XDG_STATE_HOME = join(root, "state");
  const adapter = createModeratorAdapter({ client: value.client, generate: value.generate }, [{ providerID: "p", modelID: "m" }]);
  await adapter.replay("s4", false);
  await new Promise((resolve) => { setTimeout(resolve, 150); });
  assert.equal(value.traces.length, 1);
  assert.equal(value.traces[0]?.includes("Classifier Decision (m)"), true);
  assert.equal(value.toasts.some((text) => text.includes("no finished assistant")), false);
});

test("replay hides every moderation message after the judged assistant", async () => {
  const value = memory("more work remains", "AGENT_CONTINUING", "WORK_REMAINS");
  const store = value.client.session.messages as () => Promise<{ data: MessageFact[] }>;
  const list = (await store()).data;
  list.push({ info: { id: "note", role: "user", parentID: "a1" }, parts: [{ type: "text", text: "⚠️ Automated Moderation: old", synthetic: true, metadata: { moderation: true } }] });
  list.push({ info: { id: "zz", role: "user", parentID: "note" }, parts: [{ type: "text", text: "Continue the unfinished work.", synthetic: true, metadata: { moderation: true } }] });
  const root = await mkdtemp(join(tmpdir(), "moderator-test-"));
  process.env.XDG_STATE_HOME = join(root, "state");
  const adapter = createModeratorAdapter({ client: value.client, generate: value.generate }, [{ providerID: "p", modelID: "m" }]);
  await adapter.replay("s3", false);
  await new Promise((resolve) => { setTimeout(resolve, 150); });
  assert.equal(value.continuations, 1);
  assert.equal(value.traces.length, 1);
});
