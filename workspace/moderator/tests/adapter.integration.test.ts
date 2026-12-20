import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { createModeratorAdapter, type ModeratorClient } from "../src/adapter.ts";
import { persistState, sessionDirectory } from "../src/audit.ts";
import { buildCaseState } from "../src/context.ts";
import { createInitialState } from "../src/fsm.ts";
import { DEFAULT_MODERATOR_CONFIG, type ModeratorConfig } from "../src/moderator-config.ts";
import { CLASSIFIER_SYSTEM_PROMPT } from "../src/prompt.ts";
import { ESCALATION_LIMIT, type MessageFact } from "../src/types.ts";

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
  promptBodies: Record<string, unknown>[];
  promptAsyncBodies: Record<string, unknown>[];
  toasts: string[];
  reverts: string[];
  unreverts: number;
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
  const promptBodies: Record<string, unknown>[] = [];
  const promptAsyncBodies: Record<string, unknown>[] = [];
  const reverts: string[] = [];
  let unreverts = 0;
  let continuations = 0;
  let revertMessageID: string | undefined;
  const messages = history(response, agent);
  const client = {
    session: {
      async prompt(input: { path: { id: string }; body: Record<string, unknown> }) {
        promptBodies.push(input.body);
        const parts = input.body.parts as Array<{ text?: string }>;
        traces.push(parts[0]?.text ?? "");
        return { data: { info: { id: `m${traces.length}` } } };
      },
      async promptAsync(input: { body: Record<string, unknown> }) {
        promptAsyncBodies.push(input.body);
        continuations += 1;
        const parts = input.body.parts as Array<{ text?: string }>;
        for (const part of parts) continuationParts.push(part.text ?? "");
        return { data: { info: { id: "c1" } } };
      },
      async messages() { return { data: messages }; },
      async get() { return { data: { directory: "/", agent: "build", model: { id: "m", providerID: "p" }, ...(revertMessageID === undefined ? {} : { revert: { messageID: revertMessageID } }) } }; },
      async todo() { return { data: todos }; },
      async revert(input: { body: { messageID: string } }) {
        reverts.push(input.body.messageID);
        revertMessageID = input.body.messageID;
        return { data: {} };
      },
      async unrevert() {
        unreverts += 1;
        revertMessageID = undefined;
        return { data: {} };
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
    promptBodies,
    promptAsyncBodies,
    reverts,
    get unreverts() { return unreverts; },
    get continuations() { return continuations; },
    generate: async () => ({ toolInput: { decision, reason } }),
  };
}

async function run(memoryValue: Memory & { generate: (call: unknown) => Promise<{ toolInput: Record<string, string> }> }, again = false, config: ModeratorConfig = DEFAULT_MODERATOR_CONFIG): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "moderator-test-"));
  process.env.XDG_STATE_HOME = join(root, "state");
  process.env.XDG_CONFIG_HOME = join(root, "config");
  const adapter = createModeratorAdapter({ client: memoryValue.client, generate: memoryValue.generate }, [{ providerID: "p", modelID: "m" }], config);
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

test("unfinished response sends one continuation message and no trace", async () => {
  const value = memory("more work remains", "AGENT_CONTINUING", "WORK_REMAINS");
  await run(value);
  assert.equal(value.continuations, 1);
  assert.equal(value.traces.length, 0);
  assert.equal(value.continuationParts.length, 1);
  assert.equal(value.continuationParts.filter((text) => text.includes("work appears unfinished")).length, 1);
  assert.equal(value.continuationParts.some((text) => text.includes("Classifier Decision (m)")), true);
});

test("work-remains continuation includes the current todo list once", async () => {
  const todos = [
    { status: "in_progress", content: "Step one" },
    { status: "pending", content: "Step two" },
  ];
  const value = memory("more work remains", "AGENT_CONTINUING", "WORK_REMAINS", "build", todos);
  await run(value);
  assert.equal(value.continuations, 1);
  assert.equal(value.traces.length, 0);
  assert.equal(value.continuationParts.filter((text) => text.includes("Current todo list:")).length, 1);
  const visible = value.continuationParts.find((text) => text.includes("Current todo list:")) ?? "";
  assert.equal(visible.includes("- [~] Step one"), true);
  assert.equal(visible.includes("- [ ] Step two"), true);
  assert.equal(visible.includes("\n\nClassifier Decision (m)"), true);
});

test("work-remains context puts goals above the todo list", async () => {
  const base = await mkdtemp(join(tmpdir(), "moderator-goals-adapter-"));
  try {
    const goalsRoot = join(base, "goals");
    const work = join(base, "work", "project");
    await mkdir(work, { recursive: true });
    const goalPath = join(goalsRoot, relative("/", work), "GOALS.md");
    await mkdir(dirname(goalPath), { recursive: true });
    await writeFile(goalPath, "Adapter goal text.", "utf8");
    const todos = [{ status: "pending", content: "Step one" }];
    const value = memory("more work remains", "AGENT_CONTINUING", "WORK_REMAINS", "build", todos);
    value.client.session.get = async () => ({ data: { directory: work, agent: "build", model: { id: "m", providerID: "p" } } });
    process.env.XDG_STATE_HOME = join(base, "state");
    process.env.XDG_CONFIG_HOME = join(base, "config");
    const adapter = createModeratorAdapter({ client: value.client, generate: value.generate, goalsRoot }, [{ providerID: "p", modelID: "m" }]);
    adapter.event({ type: "session.status", properties: { sessionID: "s1", status: { type: "busy" } } });
    adapter.event({ type: "session.status", properties: { sessionID: "s1", status: { type: "idle" } } });
    await new Promise((resolve) => { setTimeout(resolve, 150); });
    assert.equal(value.traces.length, 0);
    assert.equal(value.continuationParts.filter((text) => text.includes("Goals:")).length, 1);
    const visible = value.continuationParts.find((text) => text.includes("Goals:")) ?? "";
    assert.equal(visible.includes("Adapter goal text."), true);
    assert.equal(visible.indexOf("Goals:") < visible.indexOf("Current todo list:"), true);
    assert.equal(visible.includes("Current todo list:\n- [ ] Step one"), true);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("complete and empty-todo rulings omit the todo list", async () => {
  const complete = memory("done", "AGENT_COMPLETE", "WORK_COMPLETE", "build", [{ status: "pending", content: "Step one" }]);
  await run(complete);
  assert.equal(complete.traces[0]?.includes("Current todo list:"), false);
  const continuing = memory("more work remains", "AGENT_CONTINUING", "WORK_REMAINS");
  await run(continuing);
  assert.equal(continuing.traces.length, 0);
  assert.equal(continuing.continuationParts.some((text) => text.includes("Current todo list:")), false);
});

test("blocked reasons reach the trace text and trace kind", async () => {
  const cases = [["AWAITING_OPERATOR", "awaiting-operator", "operator action required"], ["AWAITING_USER", "awaiting-user", "awaiting user input"]];
  for (const [reason, kind, line] of cases) {
    const value = memory("waiting", "AGENT_BLOCKED", reason as string);
    await run(value);
    assert.equal(value.traces.length, 1);
    assert.equal(value.traces[0]?.includes(line as string), true);
    assert.equal((value.promptBodies[0]?.parts as Array<{ metadata?: { moderationKind?: string } }>)[0]?.metadata?.moderationKind, kind);
  }
});

test("answer mode continuation uses the answer directive", async () => {
  const value = memory("I could not find an answer.", "AGENT_STALLED", "NO_PROGRESS", "answer");
  await run(value);
  assert.equal(value.continuations, 1);
  assert.equal(value.traces.length, 0);
  assert.equal(value.continuationParts.some((text) => text.includes("answer the user's question")), true);
  assert.equal(value.continuationParts.some((text) => text.includes("Continue the unfinished work")), false);
  assert.equal(value.continuationParts.some((text) => text.includes("do not perform implementation work")), true);
});

test("build mode continuation keeps the work directive", async () => {
  const value = memory("more work remains", "AGENT_CONTINUING", "WORK_REMAINS", "build");
  await run(value);
  assert.equal(value.continuations, 1);
  assert.equal(value.traces.length, 0);
  assert.equal(value.continuationParts.some((text) => text.includes("Continue the unfinished work")), true);
  assert.equal(value.continuationParts.some((text) => text.includes("work appears unfinished")), true);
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
  const root = await mkdtemp(join(tmpdir(), "moderator-test-"));
  process.env.XDG_STATE_HOME = join(root, "state");
  const adapter = createModeratorAdapter({ client: value.client, generate: value.generate }, [{ providerID: "p", modelID: "m" }]);
  await adapter.replay("s1", false);
  await new Promise((resolve) => { setTimeout(resolve, 150); });
  assert.deepEqual(value.reverts, ["note"]);
  assert.equal(value.unreverts, 0);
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
  const config: ModeratorConfig = {
    ...DEFAULT_MODERATOR_CONFIG,
    limits: { ...DEFAULT_MODERATOR_CONFIG.limits, contextTokens: 1 },
  };
  await run(value, false, config);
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
  const config: ModeratorConfig = {
    ...DEFAULT_MODERATOR_CONFIG,
    limits: { ...DEFAULT_MODERATOR_CONFIG.limits, contextTokens: tokens - 1 },
  };
  await run(value, false, config);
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
  value.client.session.get = async () => ({ data: { directory: "/", agent: "build", model: { id: "m", providerID: "p" }, revert: { messageID: "note" } } });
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
  assert.deepEqual(value.reverts, ["note"]);
  assert.equal(value.unreverts, 0);
  assert.equal(value.continuations, 1);
  assert.equal(value.traces.length, 0);
  assert.equal(value.continuationParts.length, 1);
});

test("replay restores its revert when eligibility skips", async () => {
  const value = memory("plan completed", "AGENT_COMPLETE", "WORK_COMPLETE", "plan");
  const store = value.client.session.messages as () => Promise<{ data: MessageFact[] }>;
  const list = (await store()).data;
  list.push({ info: { id: "note", role: "user", parentID: "a1" }, parts: [{ type: "text", text: "⚠️ Automated Moderation: old ruling" }] });
  const root = await mkdtemp(join(tmpdir(), "moderator-test-"));
  process.env.XDG_STATE_HOME = join(root, "state");
  const adapter = createModeratorAdapter({ client: value.client, generate: value.generate }, [{ providerID: "p", modelID: "m" }]);
  await adapter.replay("s5", false);
  await new Promise((resolve) => { setTimeout(resolve, 150); });
  assert.deepEqual(value.reverts, ["note"]);
  assert.equal(value.unreverts, 1);
  assert.equal(value.traces.length, 0);
  assert.equal(value.continuations, 0);
  const session = await value.client.session.get({ path: { id: "s5" } });
  assert.equal(session.data?.revert, undefined);
});

test("replay restores its revert when classification fails", async () => {
  const value = memory("Work remains.", "AGENT_CONTINUING", "WORK_REMAINS");
  const store = value.client.session.messages as () => Promise<{ data: MessageFact[] }>;
  const list = (await store()).data;
  list.push({ info: { id: "note", role: "user", parentID: "a1" }, parts: [{ type: "text", text: "⚠️ Automated Moderation: old ruling" }] });
  value.generate = async () => { throw new Error("provider offline"); };
  const root = await mkdtemp(join(tmpdir(), "moderator-test-"));
  process.env.XDG_STATE_HOME = join(root, "state");
  const adapter = createModeratorAdapter({ client: value.client, generate: value.generate }, [{ providerID: "p", modelID: "m", attempts: 1, retryDelayMs: 0 }]);
  await adapter.replay("s6", false);
  await until(() => value.toasts.some((text) => text.includes("provider offline")));
  assert.deepEqual(value.reverts, ["note"]);
  assert.equal(value.unreverts, 1);
  assert.equal(value.traces.length, 0);
  assert.equal(value.continuations, 0);
  const session = await value.client.session.get({ path: { id: "s6" } });
  assert.equal(session.data?.revert, undefined);
});

test("moderator messages preserve the active agent and model", async () => {
  const identity = { directory: "/", agent: "plan", model: { id: "m1", providerID: "p1", variant: "high" } };
  const complete = memory("done", "AGENT_COMPLETE", "WORK_COMPLETE");
  complete.client.session.get = async () => ({ data: identity });
  await run(complete);
  assert.equal(complete.promptBodies.length, 1);
  assert.equal(complete.promptBodies[0]?.agent, "plan");
  assert.deepEqual(complete.promptBodies[0]?.model, { providerID: "p1", modelID: "m1" });
  assert.equal(complete.promptBodies[0]?.variant, "high");
  assert.deepEqual((complete.promptBodies[0]?.parts as Array<{ metadata?: unknown }>)[0]?.metadata, { moderation: true, moderationKind: "completion" });
  const continuing = memory("more work remains", "AGENT_CONTINUING", "WORK_REMAINS");
  continuing.client.session.get = async () => ({ data: identity });
  await run(continuing);
  assert.equal(continuing.promptAsyncBodies.length, 1);
  assert.equal(continuing.promptAsyncBodies[0]?.agent, "plan");
  assert.deepEqual(continuing.promptAsyncBodies[0]?.model, { providerID: "p1", modelID: "m1" });
  assert.equal(continuing.promptAsyncBodies[0]?.variant, "high");
  assert.deepEqual((continuing.promptAsyncBodies[0]?.parts as Array<{ metadata?: unknown }>)[0]?.metadata, { moderation: true, moderationKind: "continuation" });
});

test("stall limit runs Task Alignment and prompts the agent with feedback", async () => {
  const root = await mkdtemp(join(tmpdir(), "moderator-alignment-adapter-"));
  const oldState = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = join(root, "state");
  try {
    const value = memory("still stalled", "AGENT_STALLED", "NO_PROGRESS");
    await persistState(sessionDirectory("s1"), {
      ...createInitialState(),
      realUserCycleID: "u1",
      consecutiveNoProgressCount: ESCALATION_LIMIT - 1,
    });
    let calls = 0;
    const adapter = createModeratorAdapter({
      client: value.client,
      generate: value.generate,
      generateTools: async () => {
        calls += 1;
        return {
          text: "",
          toolCalls: [{
            id: "align_1",
            name: "task_alignment",
            input: { action: "prompt_agent", feedback: "Inspect the failing test and update the todo list." },
          }],
        };
      },
    }, [{ providerID: "p", modelID: "m" }]);
    adapter.event({ type: "session.status", properties: { sessionID: "s1", status: { type: "busy" } } });
    await new Promise((resolve) => { setTimeout(resolve, 50); });
    adapter.event({ type: "session.status", properties: { sessionID: "s1", status: { type: "idle" } } });
    await until(() => value.continuationParts.length >= 2);
    assert.equal(calls, 1);
    assert.equal(value.traces.length, 0);
    assert.equal(value.continuations, 1);
    assert.equal(value.continuationParts.some((text) => text.includes("Task Alignment: PROMPT AGENT (stall)\n\nInspect the failing test and update the todo list.")), true);
    assert.equal(value.continuationParts.some((text) => text.includes("Task Alignment Decision (m)")), true);
    assert.equal(value.continuationParts.find((text) => text.includes("Task Alignment:"))?.includes("Current todo list:"), false);
    assert.equal(value.promptAsyncBodies[0]?.agent, "build");
    assert.deepEqual(value.promptAsyncBodies[0]?.model, { providerID: "p", modelID: "m" });
    const tag = { moderation: true, moderationKind: "task-alignment" };
    assert.deepEqual((value.promptAsyncBodies[0]?.parts as Array<{ metadata?: unknown }>).map((part) => part.metadata), [tag, tag]);
  } finally {
    if (oldState === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = oldState;
    await rm(root, { recursive: true, force: true });
  }
});

test("stall limit show_user writes one passive Task Alignment trace", async () => {
  const root = await mkdtemp(join(tmpdir(), "moderator-alignment-user-"));
  const oldState = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = join(root, "state");
  try {
    const value = memory("still stalled", "AGENT_STALLED", "NO_PROGRESS", "build", [{ status: "in_progress", content: "Fix parser" }]);
    await persistState(sessionDirectory("s1"), {
      ...createInitialState(),
      realUserCycleID: "u1",
      consecutiveNoProgressCount: ESCALATION_LIMIT - 1,
    });
    const adapter = createModeratorAdapter({
      client: value.client,
      generate: value.generate,
      generateTools: async () => ({
        text: "",
        toolCalls: [{
          id: "align_1",
          name: "task_alignment",
          input: { action: "show_user", feedback: "The operator must provide the missing credential." },
        }],
      }),
    }, [{ providerID: "p", modelID: "m" }]);
    adapter.event({ type: "session.status", properties: { sessionID: "s1", status: { type: "busy" } } });
    await new Promise((resolve) => { setTimeout(resolve, 50); });
    adapter.event({ type: "session.status", properties: { sessionID: "s1", status: { type: "idle" } } });
    await until(() => value.traces.length === 1);
    assert.equal(value.continuations, 0);
    assert.equal(value.traces[0]?.includes("Task Alignment: SHOW USER (stall)\n\nThe operator must provide the missing credential."), true);
    assert.equal(value.traces[0]?.includes("Current todo list:\n- [~] Fix parser"), true);
    assert.equal(value.traces[0]?.includes("Task Alignment Decision (m)"), true);
    assert.equal(value.promptBodies[0]?.agent, "build");
    assert.deepEqual(value.promptBodies[0]?.model, { providerID: "p", modelID: "m" });
    assert.deepEqual((value.promptBodies[0]?.parts as Array<{ metadata?: unknown }>)[0]?.metadata, { moderation: true, moderationKind: "task-alignment" });
  } finally {
    if (oldState === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = oldState;
    await rm(root, { recursive: true, force: true });
  }
});
