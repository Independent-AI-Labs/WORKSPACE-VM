import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { buildHooks, consumeReplayRequest, type ModeratorInput } from "../src/server.ts";

function input(): ModeratorInput {
  return {
    client: {
      session: {
        messages: async () => ({ data: [] }),
        get: async () => ({ data: { directory: "/", agent: "build", model: { id: "m", providerID: "p" } } }),
        todo: async () => ({ data: [] }),
        prompt: async () => ({ data: {} }),
        promptAsync: async () => ({}),
        revert: async () => ({ data: {} }),
        unrevert: async () => ({ data: {} }),
      },
      tui: { showToast: async () => ({}) },
    },
  };
}

test("replay request flags are consumed and cleared once", () => {
  const env: NodeJS.ProcessEnv = {
    AGENTCI_RUN_MOD: "1",
    AGENTCI_RUN_MOD_SESSION: "ses_once",
    AGENTCI_RUN_MOD_FORCE: "1",
    OTHER_FLAG: "keep",
  };
  assert.deepEqual(consumeReplayRequest(env), { sessionID: "ses_once", force: true });
  assert.equal(env.AGENTCI_RUN_MOD, undefined);
  assert.equal(env.AGENTCI_RUN_MOD_SESSION, undefined);
  assert.equal(env.AGENTCI_RUN_MOD_FORCE, undefined);
  assert.equal(env.OTHER_FLAG, "keep");
  assert.equal(consumeReplayRequest(env), null);
});

test("replay request with enabled flag requires a session id", () => {
  const env: NodeJS.ProcessEnv = { AGENTCI_RUN_MOD: "1" };
  assert.throws(() => consumeReplayRequest(env), /AGENTCI_RUN_MOD_SESSION must name a session/);
  assert.equal(env.AGENTCI_RUN_MOD, undefined);
});

test("plugin hooks expose no agent tool", () => {
  const hooks = buildHooks(input(), "note", [{ providerID: "p", modelID: "m" }]);
  assert.equal(Object.hasOwn(hooks, "tool"), false);
  assert.deepEqual(Object.keys(hooks).sort(), [
    "event",
    "experimental.chat.messages.transform",
    "experimental.compaction.autocontinue",
    "experimental.session.compacting",
    "tool.execute.before",
  ]);
});

test("todowrite hook allows and blocks with Task Alignment feedback", async () => {
  const base = await mkdtemp(join(tmpdir(), "moderator-todo-hook-"));
  const oldState = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = join(base, "state");
  try {
    const baseInput = input();
    baseInput.client.session.messages = async () => ({
      data: [
        { info: { id: "u1", role: "user", time: { created: 1 } }, parts: [{ type: "text", text: "fix the parser" }] },
        { info: { id: "a1", role: "assistant", parentID: "u1", time: { created: 2 } }, parts: [{ type: "text", text: "Working on it." }] },
      ],
    });
    baseInput.client.session.get = async () => ({ data: { directory: base, agent: "plan", model: { id: "m", providerID: "p", variant: "high" } } });
    baseInput.client.session.todo = async () => ({ data: [{ status: "in_progress", content: "Fix parser" }] });
    const traces: string[] = [];
    const bodies: Record<string, unknown>[] = [];
    baseInput.client.session.prompt = async (request) => {
      bodies.push(request.body);
      const parts = request.body.parts as Array<{ text?: string }>;
      traces.push(parts[0]?.text ?? "");
      return { data: { info: { id: `m${traces.length}` } } };
    };
    let action = "allow";
    let calls = 0;
    baseInput.generateTools = async () => {
      calls += 1;
      return {
        text: "",
        toolCalls: [{ id: "c1", name: "task_alignment", input: { action, feedback: "Keep the active parser task." } }],
      };
    };
    const hooks = buildHooks(baseInput, "note", [{ providerID: "p", modelID: "m" }]);
    await hooks["tool.execute.before"](
      { tool: "read", sessionID: "s1", callID: "call_0" },
      { args: { path: "x" } },
    );
    assert.equal(calls, 0);
    await hooks["tool.execute.before"](
      { tool: "todowrite", sessionID: "s1", callID: "call_1" },
      { args: { todos: [{ content: "Fix parser", status: "in_progress" }] } },
    );
    assert.equal(calls, 1);
    assert.equal(traces.length, 1);
    assert.equal(traces[0]?.includes("Task Alignment: PASS (todowrite)\n\nKeep the active parser task."), true);
    assert.equal(traces[0]?.includes("TODO status:\n- [~] Fix parser"), true);
    assert.equal(traces[0]?.includes("Previous todo list:"), false);
    assert.equal(traces[0]?.includes("Current todo list:"), false);
    assert.equal(traces[0]?.includes("Task Alignment Decision (m)"), true);
    assert.equal(bodies[0]?.agent, "plan");
    assert.deepEqual(bodies[0]?.model, { providerID: "p", modelID: "m" });
    assert.equal(bodies[0]?.variant, "high");
    assert.deepEqual(
      (bodies[0]?.parts as Array<{ metadata?: unknown }>)[0]?.metadata,
      { moderation: true, moderationKind: "todowrite" },
    );
    action = "block";
    await assert.rejects(
      hooks["tool.execute.before"](
        { tool: "todowrite", sessionID: "s1", callID: "call_2" },
        { args: { todos: [{ content: "Fix parser", status: "completed" }] } },
      ),
      /Task Alignment blocked todowrite: Keep the active parser task\./,
    );
    assert.equal(calls, 2);
    assert.equal(traces.length, 2);
    assert.equal(traces[1]?.includes("Task Alignment: BLOCK (todowrite)\n\nKeep the active parser task."), true);
    assert.equal(traces[1]?.includes("TODO status (not applied):\n- [~] -> [x] Fix parser"), true);
    assert.equal(bodies[1]?.agent, "plan");
    assert.deepEqual(bodies[1]?.model, { providerID: "p", modelID: "m" });
    assert.equal(bodies[1]?.variant, "high");
    assert.deepEqual(
      (bodies[1]?.parts as Array<{ metadata?: unknown }>)[0]?.metadata,
      { moderation: true, moderationKind: "todowrite" },
    );
  } finally {
    if (oldState === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = oldState;
    await rm(base, { recursive: true, force: true });
  }
});

test("todowrite hook auto-allows changes that only move tasks to in_progress", async () => {
  const base = await mkdtemp(join(tmpdir(), "moderator-todo-deterministic-"));
  const oldState = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = join(base, "state");
  try {
    const baseInput = input();
    baseInput.client.session.messages = async () => ({
      data: [
        { info: { id: "u1", role: "user", time: { created: 1 } }, parts: [{ type: "text", text: "fix two files" }] },
        { info: { id: "a1", role: "assistant", parentID: "u1", time: { created: 2 } }, parts: [{ type: "text", text: "Working on both." }] },
      ],
    });
    baseInput.client.session.get = async () => ({ data: { directory: base, agent: "plan", model: { id: "m", providerID: "p" } } });
    baseInput.client.session.todo = async () => ({
      data: [
        { content: "Fix parser", status: "pending", priority: "high" },
        { content: "Add test", status: "completed", priority: "low" },
      ],
    });
    const traces: string[] = [];
    baseInput.client.session.prompt = async (request) => {
      const parts = request.body.parts as Array<{ text?: string }>;
      traces.push(parts[0]?.text ?? "");
      return { data: { info: { id: `m${traces.length}` } } };
    };
    let calls = 0;
    baseInput.generateTools = async () => {
      calls += 1;
      throw new Error("Task Alignment LLM path must not run for deterministic in_progress updates");
    };
    const hooks = buildHooks(baseInput, "note", [{ providerID: "p", modelID: "m" }]);
    await hooks["tool.execute.before"](
      { tool: "todowrite", sessionID: "s1", callID: "call_1" },
      {
        args: {
          todos: [
            { content: "Fix parser", status: "in_progress", priority: "high" },
            { content: "Add test", status: "in_progress", priority: "low" },
          ],
        },
      },
    );
    assert.equal(calls, 0);
    assert.equal(traces.length, 1);
    assert.equal(traces[0]?.includes("Task Alignment: PASS (todowrite)\n\nDeterministic pass: all tracked task changes move tasks to in_progress."), true);
    assert.equal(traces[0]?.includes("TODO status:\n- [ ] -> [~] Fix parser\n- [x] -> [~] Add test"), true);
    assert.equal(traces[0]?.includes("Task Alignment Decision (deterministic)"), true);
  } finally {
    if (oldState === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = oldState;
    await rm(base, { recursive: true, force: true });
  }
});

test("todowrite hook fails closed when alignment returns no action", async () => {
  const base = await mkdtemp(join(tmpdir(), "moderator-todo-hook-fail-"));
  const oldState = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = join(base, "state");
  try {
    const baseInput = input();
    baseInput.client.session.get = async () => ({ data: { directory: base, agent: "build", model: { id: "m", providerID: "p" } } });
    const traces: string[] = [];
    baseInput.client.session.prompt = async (request) => {
      const parts = request.body.parts as Array<{ text?: string }>;
      traces.push(parts[0]?.text ?? "");
      return { data: { info: { id: `m${traces.length}` } } };
    };
    baseInput.generateTools = async () => ({ text: "no tool", toolCalls: [] });
    const hooks = buildHooks(baseInput, "note", [{ providerID: "p", modelID: "m" }]);
    await assert.rejects(
      hooks["tool.execute.before"](
        { tool: "todowrite", sessionID: "s1", callID: "call_1" },
        { args: { todos: [] } },
      ),
      /Task Alignment blocked todowrite:/,
    );
    assert.equal(traces.length, 1);
    assert.equal(traces[0]?.includes("Task Alignment: ERROR (todowrite)"), true);
  } finally {
    if (oldState === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = oldState;
    await rm(base, { recursive: true, force: true });
  }
});

test("todowrite alignment includes a user message newer than the persisted assistant", async () => {
  const base = await mkdtemp(join(tmpdir(), "moderator-todo-current-user-"));
  const oldState = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = join(base, "state");
  try {
    const baseInput = input();
    baseInput.client.session.messages = async () => ({
      data: [
        { info: { id: "u0", role: "user", time: { created: 1 } }, parts: [{ type: "text", text: "old task" }] },
        { info: { id: "a0", role: "assistant", parentID: "u0", time: { created: 2 } }, parts: [{ type: "text", text: "old answer" }] },
        {
          info: { id: "u1", role: "user", parentID: "a0", time: { created: 3 } },
          parts: [{ type: "text", text: "APPROVED, use the same plugin" }],
        },
      ],
    });
    baseInput.client.session.get = async () => ({ data: { directory: base, agent: "build", model: { id: "m", providerID: "p" } } });
    baseInput.client.session.todo = async () => ({ data: [] });
    baseInput.client.session.prompt = async () => ({ data: { info: { id: "trace" } } });
    const prompts: string[] = [];
    baseInput.generateTools = async (call) => {
      const first = call.messages[0];
      prompts.push(first?.role === "user" ? first.text : "");
      return {
        text: "",
        toolCalls: [{ id: "c1", name: "task_alignment", input: { action: "allow", feedback: "Proceed." } }],
      };
    };
    const hooks = buildHooks(baseInput, "note", [{ providerID: "p", modelID: "m" }]);
    await hooks["tool.execute.before"](
      { tool: "todowrite", sessionID: "s1", callID: "call_1" },
      { args: { todos: [{ content: "Bridge prompts", status: "pending" }] } },
    );
    assert.equal(prompts.length, 1);
    assert.match(prompts[0] ?? "", /- old task\n- APPROVED, use the same plugin/);
  } finally {
    if (oldState === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = oldState;
    await rm(base, { recursive: true, force: true });
  }
});

test("hooks still inject the user note", async () => {
  const hooks = buildHooks(input(), "Keep replies short.", [{ providerID: "p", modelID: "m" }]);
  const output = { messages: [{ info: { role: "user", sessionID: "sess_test" }, parts: [{ type: "text", text: "hello" }] as unknown[] }] };
  await hooks["experimental.chat.messages.transform"]({}, output);
  assert.deepEqual(output.messages[0].parts[1], { type: "text", text: "Moderator (user-note): Keep replies short.", synthetic: true });
});

test("hooks append session goals to the injected reminder", async () => {
  const base = await mkdtemp(join(tmpdir(), "moderator-hook-goals-"));
  try {
    const goalsRoot = join(base, "goals");
    const work = join(base, "work", "project");
    await mkdir(work, { recursive: true });
    const goalPath = join(goalsRoot, relative("/", work), "ses_hook_GOALS.md");
    await mkdir(dirname(goalPath), { recursive: true });
    await writeFile(goalPath, "Session goal text.", "utf8");
    const baseInput = input();
    baseInput.goalsRoot = goalsRoot;
    baseInput.client.session.get = async () => ({ data: { directory: work, agent: "build", model: { id: "m", providerID: "p" } } });
    const hooks = buildHooks(baseInput, "Keep replies short.", [{ providerID: "p", modelID: "m" }]);
    const output = { messages: [{ info: { role: "user", sessionID: "ses_hook" }, parts: [{ type: "text", text: "hello" }] as unknown[] }] };
    await hooks["experimental.chat.messages.transform"]({}, output);
    assert.deepEqual(output.messages[0].parts[1], { type: "text", text: "Moderator (user-note): Keep replies short.", synthetic: true });
    const goalPart = output.messages[0].parts[2] as { text?: string; synthetic?: boolean };
    assert.equal(goalPart.synthetic, true);
    assert.equal(goalPart.text?.startsWith("Moderator (goals): Goals:\n"), true);
    assert.equal(goalPart.text?.includes("Session goal text."), true);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});
