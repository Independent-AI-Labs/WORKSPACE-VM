import test from "node:test";
import assert from "node:assert/strict";
import { buildCaseState, realUserAncestor, selectWindow } from "../src/context.ts";
import { loadSessionTurn, type SessionSource } from "../src/session-data.ts";
import type { MessageFact, MessagePart } from "../src/types.ts";

// Shapes recorded from opencode 1.19.5 sessions: user messages have no
// parentID, and every assistant step is parented to the latest user message.
function user(id: string, text: string): MessageFact {
  return { info: { id, role: "user", time: { created: 1 } }, parts: [{ type: "text", text }] };
}

function note(id: string, text: string): MessageFact {
  return {
    info: { id, role: "user", time: { created: 1 } },
    parts: [{ type: "text", text, metadata: { moderation: true, moderationKind: "alignment" } }],
  };
}

function step(id: string, parentID: string, text: string, tools: MessagePart[] = []): MessageFact {
  return {
    info: { id, role: "assistant", parentID, finish: tools.length > 0 ? "tool-calls" : "stop", time: { created: 2 } },
    parts: [{ type: "text", text }, ...tools],
  };
}

function failedTool(tool: string, error: string, input: Record<string, unknown> = {}): MessagePart {
  const state = { status: "error", input, error };
  return { type: "tool", tool, state };
}

const QUESTION = { questions: [{ question: "Include oc2?", header: "Scope", options: [] }] };

function answeredQuestion(answer: string): MessagePart {
  const state = {
    status: "completed",
    input: QUESTION,
    output: `User has answered your questions: "Include oc2?"="${answer}".`,
    metadata: { answers: [[answer]] },
  };
  return { type: "tool", tool: "question", state };
}

test("tool activity covers every step since the last real user message", () => {
  const bash = (command: string): MessagePart => ({
    type: "tool", tool: "bash", state: { status: "completed", input: { command }, output: "ok" },
  });
  const messages = [
    user("m1", "fix it"),
    step("m2", "m1", "looking", [bash("first-command")]),
    step("m3", "m1", "editing", [bash("second-command")]),
    step("m4", "m1", "done"),
  ];
  const activity = selectWindow(messages[3], messages).toolActivity.join("\n");
  assert.match(activity, /first-command/);
  assert.match(activity, /second-command/);
});

test("the latest step alone is the judged response", () => {
  const messages = [user("m1", "fix it"), step("m2", "m1", "still looking"), step("m3", "m1", "all done")];
  assert.equal(selectWindow(messages[2], messages).response, "all done");
});

test("earlier prompts survive without parent links", () => {
  const messages = [
    user("m1", "first request"),
    step("m2", "m1", "answer"),
    user("m3", "second request"),
    step("m4", "m3", "answer"),
  ];
  assert.deepEqual(selectWindow(messages[3], messages).prompts, ["first request", "second request"]);
});

test("a moderator note neither ends the turn nor hides the real request", () => {
  const messages = [
    user("m1", "real request"),
    step("m2", "m1", "working", [failedTool("bash", "exit 1", { command: "before-note" })]),
    note("m3", "Task Alignment: PASS (todowrite)"),
    step("m4", "m3", "done"),
  ];
  const selected = selectWindow(messages[3], messages);
  assert.equal(realUserAncestor(messages[3], messages)?.info.id, "m1");
  assert.deepEqual(selected.prompts, ["real request"]);
  assert.match(selected.toolActivity.join("\n"), /before-note/);
});

test("a compaction marker is not a user request", () => {
  const messages: MessageFact[] = [
    user("m1", "real request"),
    { info: { id: "m2", role: "user", time: { created: 1 } }, parts: [{ type: "compaction" }] },
    { info: { id: "m3", role: "assistant", parentID: "m2", mode: "compaction", agent: "compaction" }, parts: [{ type: "text", text: "summary" }] },
    {
      info: { id: "m4", role: "user", time: { created: 1 } },
      parts: [{ type: "text", text: "Continue if you have next steps", synthetic: true, metadata: { compaction_continue: true } }],
    },
    step("m5", "m4", "done"),
  ];
  assert.deepEqual(selectWindow(messages[4], messages).prompts, ["real request"]);
});

test("question answers are reported as user decisions", () => {
  const messages = [
    user("m1", "fix it"),
    step("m2", "m1", "asking", [answeredQuestion("Yes, both")]),
    step("m3", "m1", "done"),
  ];
  const decisions = selectWindow(messages[2], messages).decisions.join("\n");
  assert.match(decisions, /Include oc2\?/);
  assert.match(decisions, /Yes, both/);
});

test("dismissed questions and rejected permissions are reported as user decisions", () => {
  const messages = [
    user("m1", "fix it"),
    step("m2", "m1", "asking", [failedTool("question", "The user dismissed this question", QUESTION)]),
    step("m3", "m1", "trying", [
      failedTool("bash", "The user rejected permission to use this specific tool call.", { command: "make deploy" }),
    ]),
    step("m4", "m1", "done"),
  ];
  const decisions = selectWindow(messages[3], messages).decisions;
  assert.equal(decisions.length, 2);
  assert.match(decisions[0] ?? "", /dismissed.*Include oc2\?/i);
  assert.match(decisions[1] ?? "", /rejected.*make deploy/i);
});

test("a standing rule denial and an ordinary failure are not user decisions", () => {
  const messages = [
    user("m1", "fix it"),
    step("m2", "m1", "trying", [
      failedTool("edit", "The user has specified a rule which prevents you from using this specific tool call. Here are some of the relevant rules []"),
      failedTool("bash", "Tool execution aborted"),
    ]),
    step("m3", "m1", "done"),
  ];
  assert.deepEqual(selectWindow(messages[2], messages).decisions, []);
});

test("attachments and subtasks appear in the user request", () => {
  const message = user("m1", "check these");
  message.parts.push({ type: "file", filename: "log.txt", mime: "text/plain" }, { type: "subtask", prompt: "review it" });
  const messages = [message, step("m2", "m1", "done")];
  assert.match(selectWindow(messages[1], messages).prompts[0] ?? "", /check these\n\[attached file: log\.txt\]\n\[subtask: review it\]/);
});

test("the case state fits its budget, keeps the newest tool calls and states omissions", () => {
  const toolActivity = Array.from({ length: 200 }, (_, index) => `call-${index} ${"x".repeat(1000)}`);
  const extras = { earlierSteps: [], decisions: ["User answered \"Q\": yes"], moderatorFeedback: [], planMode: true };
  const text = buildCaseState({ todos: [], previousResponse: "done", userMessages: ["go"], toolActivity, agentMode: "build", extras });
  assert.match(text, /call-199 /);
  assert.equal(text.includes("call-0 "), false);
  assert.match(text, /\[\d+ older omitted\]/);
  assert.match(text, /User answered "Q": yes/);
  assert.match(text, /plan mode/);
});

function sessionSource(parents: Record<string, string | undefined>): SessionSource {
  return {
    session: {
      async messages({ path }) {
        return { data: [user(`${path.id}-m1`, `request in ${path.id}`), step(`${path.id}-m2`, `${path.id}-m1`, "asking", [answeredQuestion(`answer in ${path.id}`)])] };
      },
      async get({ path }) {
        return { data: { directory: "/tmp", agent: "build", model: { id: "m", providerID: "p" }, parentID: parents[path.id] } };
      },
      async todo() { return { data: [] }; },
    },
  };
}

test("a child session receives requests and decisions from every parent session", async () => {
  const source = sessionSource({ ses_child: "ses_mid", ses_mid: "ses_root" });
  const { scope } = await loadSessionTurn(source, "ses_child", "/tmp/moderator-no-goals");
  assert.deepEqual(scope.parentRequests, ["request in ses_root", "request in ses_mid"]);
  assert.match(scope.parentDecisions.join("\n"), /answer in ses_root[\s\S]*answer in ses_mid/);
});

test("a parent session cycle fails closed", async () => {
  const source = sessionSource({ ses_child: "ses_mid", ses_mid: "ses_child" });
  await assert.rejects(loadSessionTurn(source, "ses_child", "/tmp/moderator-no-goals"), /parent session cycle/);
});

test("tool activity shows status and error", () => {
  const messages = [user("m1", "fix it"), step("m2", "m1", "done", [failedTool("bash", "exit code 2")])];
  const activity = selectWindow(messages[1], messages).toolActivity.join("\n");
  assert.match(activity, /status=error/);
  assert.match(activity, /exit code 2/);
});
