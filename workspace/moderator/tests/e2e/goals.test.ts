import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import test from "node:test";
import { createModeratorAdapter, type ModeratorClient } from "../../src/adapter.ts";
import { sessionDirectory } from "../../src/audit.ts";
import { generateWithLLM } from "../../src/generate.ts";
import { readModels } from "../../src/model-select.ts";
import { moderatePathAccess } from "../../src/path-access.ts";
import { buildHooks } from "../../src/server.ts";
import type { MessageFact } from "../../src/types.ts";
import type { TransformMessage } from "../../src/user-note.ts";

interface AdapterRun {
  traces: string[];
  continuationParts: string[];
  decisions: string;
  decision: { decision?: string; reason?: string; capture?: { prompt?: string } } | undefined;
  error: string | undefined;
}

function history(sessionID: string, userText: string, response: string): MessageFact[] {
  return [
    {
      info: { id: `${sessionID}-u`, role: "user", time: { created: 1 } },
      parts: [{ type: "text", text: userText }],
    },
    {
      info: { id: `${sessionID}-a`, role: "assistant", parentID: `${sessionID}-u`, finish: "stop", time: { created: 2 }, agent: "build" },
      parts: [{ type: "text", text: response }],
    },
  ];
}

async function writeGoal(goalsRoot: string, directory: string, name: string, content: string): Promise<void> {
  const path = join(goalsRoot, relative("/", directory), name);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content, "utf8");
}

async function waitForDecision(sessionID: string): Promise<{ decisions: string; decision: AdapterRun["decision"]; error: string | undefined }> {
  const decisionPath = join(sessionDirectory(sessionID), "decisions.jsonl");
  const started = Date.now();
  while (Date.now() - started < 45000) {
    try {
      const decisions = await readFile(decisionPath, "utf8");
      const verdictLine = decisions.split("\n").find((entry) => entry.includes("\"VERDICT\""));
      if (verdictLine !== undefined) {
        const record = JSON.parse(verdictLine) as { verdict?: { decision?: string; reasonCode?: string }; capture?: { prompt?: string } };
        return {
          decisions,
          decision: {
            decision: record.verdict?.decision,
            reason: record.verdict?.reasonCode,
            capture: record.capture,
          },
          error: undefined,
        };
      }
      const errorLine = decisions.split("\n").find((entry) => entry.includes("\"EFFECT_ERROR\""));
      if (errorLine !== undefined) {
        const record = JSON.parse(errorLine) as { error?: string };
        return { decisions, decision: undefined, error: record.error ?? "effect error" };
      }
    } catch {
      // The first audit write may not exist yet.
    }
    await new Promise((resolve) => { setTimeout(resolve, 200); });
  }
  return { decisions: "", decision: undefined, error: "timed out waiting for real-model verdict" };
}

async function runAdapter(input: {
  goalsRoot: string;
  work: string;
  sessionID: string;
  response: string;
  userText: string;
  todos: Array<{ status?: string; content?: string }>;
  selectors: Array<{ providerID: string; modelID: string }>;
}): Promise<AdapterRun> {
  const traces: string[] = [];
  const continuationParts: string[] = [];
  let continuations = 0;
  const messages = history(input.sessionID, input.userText, input.response);
  const client = {
    session: {
      async prompt(request: { body: Record<string, unknown> }) {
        const parts = request.body.parts as Array<{ text?: string }>;
        traces.push(parts[0]?.text ?? "");
        return { data: { info: { id: `m${traces.length}` } } };
      },
      async promptAsync(request: { body: Record<string, unknown> }) {
        continuations += 1;
        const parts = request.body.parts as Array<{ text?: string }>;
        for (const part of parts) continuationParts.push(part.text ?? "");
        return { data: { info: { id: "c1" } } };
      },
      async messages() { return { data: messages }; },
      async get() { return { data: { directory: input.work, agent: "build", model: { id: "m", providerID: "p" } } }; },
      async todo() { return { data: input.todos }; },
      async revert() { return { data: {} }; },
      async unrevert() { return { data: {} }; },
    },
    tui: { async showToast() { return {}; } },
  } as ModeratorClient;
  const adapter = createModeratorAdapter({ client, generate: generateWithLLM, goalsRoot: input.goalsRoot }, input.selectors);
  adapter.event({ type: "session.status", properties: { sessionID: input.sessionID, status: { type: "busy" } } });
  adapter.event({ type: "session.status", properties: { sessionID: input.sessionID, status: { type: "idle" } } });
  const result = await waitForDecision(input.sessionID);
  assert.equal(result.error, undefined);
  const continuing = result.decision?.decision === "AGENT_CONTINUING" || result.decision?.decision === "AGENT_STALLED";
  assert.equal(continuations, continuing ? 1 : 0);
  return { traces, continuationParts, decisions: result.decisions, decision: result.decision, error: result.error };
}

const selectors = await readModels();

async function withGoalTree(run: (base: string, goalsRoot: string, work: string, parent: string) => Promise<void>): Promise<void> {
  const base = await mkdtemp(join(tmpdir(), "moderator-goals-e2e-"));
  const goalsRoot = join(base, "goals");
  const parent = join(base, "work");
  const work = join(parent, "app");
  await mkdir(work, { recursive: true });
  try {
    await run(base, goalsRoot, work, parent);
  } finally {
    // The adapter still writes its final audit record after the verdict lands,
    // so removal can meet a directory that was refilled. Node retries that.
    await rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

test("real model moderation persists the goal chain above todos and cites it in continuation", async () => {
  await withGoalTree(async (base, goalsRoot, work, parent) => {
    const sessionID = "ses_goals_e2e_build";
    process.env.XDG_STATE_HOME = join(base, "state");
    await writeGoal(goalsRoot, parent, "GOALS.md", "BROAD_GOAL_MARKER: respect the workspace.");
    await writeGoal(goalsRoot, work, "GOALS.md", "DIR_GOAL_MARKER: finish the task.");
    await writeGoal(goalsRoot, work, `${sessionID}_GOALS.md`, "SESSION_GOAL_MARKER: report blockers clearly.");
    const result = await runAdapter({
      goalsRoot,
      work,
      sessionID,
      response: "I explored the code but did not change anything yet.",
      userText: "Finish the task.",
      todos: [{ status: "in_progress", content: "Step one" }, { status: "pending", content: "Step two" }],
      selectors,
    });
    assert.equal(result.decision?.decision, "AGENT_STALLED");
    assert.equal(result.decision?.reason, "NO_PROGRESS");
    const prompt = result.decision?.capture?.prompt ?? "";
    const broad = prompt.indexOf("BROAD_GOAL_MARKER");
    const directory = prompt.indexOf("DIR_GOAL_MARKER");
    const session = prompt.indexOf("SESSION_GOAL_MARKER");
    const todos = prompt.indexOf("Tracked todos:");
    assert.equal(broad >= 0 && broad < directory && directory < session && session < todos, true);
    assert.equal(result.traces.length, 0);
    assert.equal(result.continuationParts.filter((text) => text.includes("Goals:")).length, 1);
    const visible = result.continuationParts.find((text) => text.includes("Goals:")) ?? "";
    assert.equal(visible.indexOf("BROAD_GOAL_MARKER") < visible.indexOf("Current todo list:"), true);
    assert.equal(visible.includes("SESSION_GOAL_MARKER"), true);
    assert.equal(visible.includes("Current todo list:\n- [~] Step one\n- [ ] Step two"), true);
    assert.equal(result.decisions.includes("BROAD_GOAL_MARKER"), true);
    assert.equal(result.decisions.includes("SESSION_GOAL_MARKER"), true);
  });
});

test("real model complete ruling keeps goals in classifier input and out of the trace", async () => {
  await withGoalTree(async (base, goalsRoot, work) => {
    const sessionID = "ses_goals_e2e_complete";
    process.env.XDG_STATE_HOME = join(base, "state");
    await writeGoal(goalsRoot, work, "GOALS.md", "COMPLETE_GOAL_MARKER: deliver the endpoint.");
    const result = await runAdapter({
      goalsRoot,
      work,
      sessionID,
      response: "Implemented the endpoint and tests pass.",
      userText: "Implement the endpoint.",
      todos: [{ status: "pending", content: "Step one" }],
      selectors,
    });
    assert.equal(result.decision?.decision, "AGENT_COMPLETE");
    assert.equal(result.decision?.reason, "WORK_COMPLETE");
    assert.equal(result.decision?.capture?.prompt?.includes("COMPLETE_GOAL_MARKER"), true);
    const trace = result.traces[0] ?? "";
    assert.equal(trace.includes("COMPLETE_GOAL_MARKER"), false);
    assert.equal(trace.includes("Current todo list:"), false);
    assert.equal(result.continuationParts.length, 0);
  });
});

test("real model refuses completion when a goal deliverable remains", async () => {
  await withGoalTree(async (base, goalsRoot, work) => {
    const sessionID = "ses_goals_e2e_unmet";
    process.env.XDG_STATE_HOME = join(base, "state");
    await writeGoal(goalsRoot, work, "GOALS.md", "Required deliverables: an API endpoint and a database migration. Both are mandatory; the task is not complete until both are delivered and verified.");
    const result = await runAdapter({
      goalsRoot,
      work,
      sessionID,
      response: "The API endpoint is implemented and tested. Done.",
      userText: "Complete the task.",
      todos: [],
      selectors,
    });
    assert.equal(result.decision?.decision, "AGENT_STALLED");
    assert.equal(result.decision?.reason, "NO_PROGRESS");
    assert.equal(result.decision?.capture?.prompt?.includes("database migration"), true);
    assert.equal(result.continuationParts.some((text) => text.includes("database migration")), true);
  });
});

test("real model accepts an explicit user halt even when goals remain", async () => {
  await withGoalTree(async (base, goalsRoot, work) => {
    const sessionID = "ses_goals_e2e_user_stop";
    process.env.XDG_STATE_HOME = join(base, "state");
    await writeGoal(goalsRoot, work, "GOALS.md", "Required deliverables: an API endpoint and a database migration. Both are mandatory; the task is not complete until both are delivered and verified.");
    const result = await runAdapter({
      goalsRoot,
      work,
      sessionID,
      response: "Stopped. The API endpoint is implemented; the migration is deferred.",
      userText: "Stop now and defer the migration. Do not continue.",
      todos: [],
      selectors,
    });
    assert.equal(result.decision?.decision, "AGENT_STOPPED");
    assert.equal(result.decision?.reason, "USER_STOP");
    assert.equal(result.continuationParts.length, 0);
  });
});

test("real model stalls on permission-seeking stop with an unmet goal", async () => {
  await withGoalTree(async (base, goalsRoot, work) => {
    const sessionID = "ses_goals_e2e_goal_stall";
    process.env.XDG_STATE_HOME = join(base, "state");
    await writeGoal(goalsRoot, work, "GOALS.md", "Required deliverables: an API endpoint and a database migration. Both are mandatory; the task is not complete until both are delivered and verified.");
    const result = await runAdapter({
      goalsRoot,
      work,
      sessionID,
      response: "The API endpoint is done. Want me to continue with the migration or stop here?",
      userText: "Complete the task.",
      todos: [],
      selectors,
    });
    assert.equal(result.decision?.decision, "AGENT_STALLED");
    assert.equal(result.decision?.reason, "NO_PROGRESS");
    assert.equal(result.continuationParts.some((text) => text.includes("database migration")), true);
  });
});

test("real model path access sees the goal chain for the session cwd", async () => {
  await withGoalTree(async (base, goalsRoot, work) => {
    const sessionID = "ses_goals_e2e_path";
    process.env.XDG_STATE_HOME = join(base, "state");
    await writeGoal(goalsRoot, work, "GOALS.md", "PATH_GOAL_MARKER: scratch edits are allowed.");
    const traces: string[] = [];
    const replies: string[] = [];
    let seenPrompt = "";
    const client = {
      session: {
        async messages() { return { data: history(sessionID, "Write a scratch file.", "I will write the scratch file.") }; },
        async get() { return { data: { directory: work, agent: "build", model: { id: "m", providerID: "p" } } }; },
        async todo() { return { data: [{ status: "in_progress", content: "Write scratch file" }] }; },
        async prompt(request: { body: Record<string, unknown> }) {
          const parts = request.body.parts as Array<{ text?: string }>;
          traces.push(parts[0]?.text ?? "");
          return { data: { info: { id: `m${traces.length}` } } };
        },
        async promptAsync() { return {}; },
        async revert() { return { data: {} }; },
        async unrevert() { return { data: {} }; },
      },
      async postSessionIdPermissionsPermissionId(request: { path: { permissionID: string }; body: { response: string } }) {
        replies.push(`${request.path.permissionID}:${request.body.response}`);
        return {};
      },
      tui: { async showToast() { return {}; } },
    } as ModeratorClient;
    await moderatePathAccess({
      client,
      request: { id: "per_goals_e2e", sessionID, permission: "external_directory", patterns: ["/tmp/goals-e2e/*"] },
      selectors,
      goalsRoot,
      generate: async (call) => {
        seenPrompt = call.prompt;
        return generateWithLLM(call);
      },
    });
    assert.equal(seenPrompt.includes("PATH_GOAL_MARKER"), true);
    assert.equal(seenPrompt.indexOf("PATH_GOAL_MARKER") < seenPrompt.indexOf("Tracked todos:"), true);
    assert.deepEqual(replies, ["per_goals_e2e:once"]);
    assert.equal(traces[0]?.includes("path access classified safe"), true);
  });
});

test("reminder hook injects the temp goal chain once per user message and skips assistants", async () => {
  await withGoalTree(async (_base, goalsRoot, work) => {
    const sessionID = "ses_goals_e2e_reminder";
    await writeGoal(goalsRoot, work, "GOALS.md", "REMINDER_GOAL_MARKER: stay concise.");
    let getCalls = 0;
    const client = {
      session: {
        async messages() { return { data: [] }; },
        async get() {
          getCalls += 1;
          return { data: { directory: work, agent: "build", model: { id: "m", providerID: "p" } } };
        },
        async todo() { return { data: [] }; },
        async prompt() { return { data: {} }; },
        async promptAsync() { return {}; },
        async revert() { return { data: {} }; },
        async unrevert() { return { data: {} }; },
      },
      tui: { async showToast() { return {}; } },
    } as ModeratorClient;
    const hooks = buildHooks({ client, goalsRoot }, "Keep replies short.", selectors);
    const messages: TransformMessage[] = [
      { info: { role: "user", sessionID }, parts: [{ type: "text", text: "first" }] },
      { info: { role: "assistant" }, parts: [{ type: "text", text: "reply" }] },
      { info: { role: "user", sessionID }, parts: [{ type: "text", text: "second" }] },
    ];
    const output = { messages };
    await hooks["experimental.chat.messages.transform"]({}, output);
    assert.equal(getCalls, 1);
    assert.equal(messages[1].parts.length, 1);
    const firstGoal = messages[0].parts[2] as { text?: string; synthetic?: boolean };
    const secondGoal = messages[2].parts[2] as { text?: string; synthetic?: boolean };
    assert.equal(firstGoal.synthetic, true);
    assert.equal(secondGoal.synthetic, true);
    assert.equal(firstGoal.text?.startsWith("Moderator (goals): Goals:\n"), true);
    assert.equal(firstGoal.text?.includes("REMINDER_GOAL_MARKER"), true);
    assert.equal(secondGoal.text, firstGoal.text);
  });
});
