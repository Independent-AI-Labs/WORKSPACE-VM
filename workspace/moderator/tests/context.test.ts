import test from "node:test";
import assert from "node:assert/strict";
import { assertFitsModeratorContext, buildCaseState, detectsRootBlock, fitPrompts, inBranch, isAbortedAssistant, isCompaction, isContextLimitError, isInjectedUser, newestModeratedAssistant, newestRealUser, realUserAncestor, selectWindow } from "../src/context.ts";
import { DEFAULT_MODERATOR_CONFIG, type ModeratorConfig } from "../src/moderator-config.ts";
import type { MessageFact } from "../src/types.ts";

function user(id: string, text: string, parentID?: string): MessageFact {
  return { info: { id, role: "user", parentID, time: { created: 1 } }, parts: [{ type: "text", text }] };
}

function assistant(id: string, text: string, parentID: string, extra: Partial<MessageFact["info"]> = {}): MessageFact {
  return { info: { id, role: "assistant", parentID, finish: "stop", time: { created: 2 }, ...extra }, parts: [{ type: "text", text }] };
}

test("builds sections in order with mode message last", () => {
  const text = buildCaseState({ todos: [], previousResponse: "done", userMessages: ["do it"], toolActivity: [], agentMode: "answer" });
  assert.ok(text.indexOf("The agent's latest response") < text.indexOf("User request(s):"));
  assert.ok(text.endsWith("The agent is answering a user question. Judge only whether the question was answered; earlier build todos do not require work."));
});

test("tool output is truncated while earlier user prompts remain available", () => {
  const config: ModeratorConfig = {
    ...DEFAULT_MODERATOR_CONFIG,
    limits: { ...DEFAULT_MODERATOR_CONFIG.limits, toolOutputChars: 8 },
  };
  const messages: MessageFact[] = [
    user("u0", "old task"),
    assistant("a0", "old reply", "u0"),
    user("u1", "new task", "a0"),
    user("u2", "also this", "u1"),
    {
      info: { id: "a1", role: "assistant", parentID: "u2", finish: "stop", time: { created: 2 } },
      parts: [
        { type: "text", text: "judged" },
        { type: "tool", tool: "bash", state: { status: "completed", input: { command: "ls" }, output: "0123456789abcdef" } },
      ],
    },
  ];
  const selected = selectWindow(messages[4], messages, config);
  const activity = selected.toolActivity;
  assert.deepEqual(selected.prompts, ["old task", "new task", "also this"]);
  assert.equal(activity.length, 1);
  assert.match(activity[0] ?? "", /\[truncated\]/);
  assert.equal(activity[0]?.includes("old"), false);
});

test("earlier user prompts cross assistants and compaction on the same branch", () => {
  const messages: MessageFact[] = [
    user("u0", "first task"),
    assistant("a0", "first answer", "u0"),
    { info: { id: "cu", role: "user", parentID: "a0", summary: true, time: { created: 3 } }, parts: [{ type: "text", text: "summary request" }] },
    assistant("ca", "summary response", "cu", { summary: true }),
    user("u1", "second task", "ca"),
    assistant("a1", "second answer", "u1"),
    { info: { id: "mod", role: "user", parentID: "a1" }, parts: [{ type: "text", text: "Automated Moderation: note", metadata: { moderation: true } }] },
    user("u2", "third task", "mod"),
    assistant("a2", "judged answer", "u2"),
  ];
  const selected = selectWindow(messages[8], messages);
  assert.deepEqual(selected.prompts, ["first task", "second task", "third task"]);
  assert.equal(selected.response, "judged answer");
});

test("prompt history keeps the latest prompt and omits older prompts beyond the budget", () => {
  const messages: MessageFact[] = [
    user("u0", "oldest"),
    assistant("a0", "old answer", "u0"),
    user("u1", "older", "a0"),
    assistant("a1", "middle answer", "u1"),
    user("u2", "latest", "a1"),
    assistant("a2", "judged answer", "u2"),
  ];
  assert.deepEqual(selectWindow(messages[5], messages).prompts, ["oldest", "older", "latest"]);
  assert.deepEqual(fitPrompts(["oldest", "older", "latest"], 12), ["older", "latest"]);
  assert.deepEqual(fitPrompts(["oldest", "older", "latest"], 3), ["latest"]);
});

test("current user message after stale assistant anchors prompt collection", () => {
  const messages: MessageFact[] = [
    user("u0", "old task"),
    assistant("a0", "old answer", "u0"),
    user("u1", "APPROVED, use the same plugin", "a0"),
  ];
  assert.equal(newestRealUser(messages)?.info.id, "u1");
  const selected = selectWindow(messages[1], messages, DEFAULT_MODERATOR_CONFIG, messages[2]);
  assert.deepEqual(selected.prompts, ["old task", "APPROVED, use the same plugin"]);
  assert.equal(selected.response, "old answer");
});

test("buildCaseState expands older prompts when the context limit doubles", () => {
  const input = {
    todos: [],
    goals: undefined,
    previousResponse: "working",
    userMessages: ["oldest request", "middle request", "latest request"],
    toolActivity: [],
    agentMode: "build" as const,
  };
  const small = buildCaseState(input, 40);
  const large = buildCaseState(input, 100);
  assert.match(small, /- middle request\n- latest request/);
  assert.equal(small.includes("- oldest request"), false);
  assert.match(large, /- oldest request\n- middle request\n- latest request/);
});

test("aborted assistant detection uses MessageAbortedError", () => {
  const aborted = assistant("a1", "", "u1", { error: { name: "MessageAbortedError", data: { message: "Aborted" } } });
  assert.equal(isAbortedAssistant(aborted), true);
  assert.equal(isAbortedAssistant(assistant("a2", "done", "u1", { error: { name: "UnknownError" } })), false);
});

test("newest assistant includes plan and compaction", () => {
  const messages = [
    user("u1", "work"),
    assistant("a1", "plan", "u1", { mode: "plan" }),
    assistant("a2", "summary", "u1", { summary: true }),
  ];
  assert.equal(newestModeratedAssistant(messages)?.info.id, "a2");
});

test("root block requires sudo inside a fence", () => {
  assert.equal(detectsRootBlock("Prose sudo mention"), false);
  assert.equal(detectsRootBlock("```bash\nsudo systemctl restart x\n```"), true);
});

test("branch walk resolves real user", () => {
  const messages = [user("u1", "work"), assistant("a1", "done", "u1")];
  assert.equal(realUserAncestor(messages[1], messages)?.info.id, "u1");
  assert.equal(inBranch(messages[0], messages, "u1"), true);
});

test("parent cycle fails closed", () => {
  const messages = [
    { info: { id: "a1", role: "assistant" as const, parentID: "a2" }, parts: [{ type: "text", text: "one" }] },
    { info: { id: "a2", role: "assistant" as const, parentID: "a1" }, parts: [{ type: "text", text: "two" }] },
  ];
  assert.throws(() => realUserAncestor(messages[0], messages), /parent cycle/);
});

test("injected moderator line is not the real user", () => {
  const messages = [
    user("u1", "work"),
    assistant("a1", "done", "u1"),
    { info: { id: "note", role: "user" as const, parentID: "a1" }, parts: [{ type: "text", text: "⚠️ Automated Moderation: old" }] },
    assistant("a2", "next", "note"),
  ];
  assert.equal(realUserAncestor(messages[3], messages)?.info.id, "u1");
});

test("visible moderator metadata excludes a message from real-user context", () => {
  const trace: MessageFact = {
    info: { id: "moderator", role: "user", parentID: "a1" },
    parts: [{ type: "text", text: "Finished.", metadata: { moderation: true, moderationKind: "completion" } }],
  };
  assert.equal(isInjectedUser(trace), true);
});

test("Task Alignment trace is not the real user", () => {
  const trace: MessageFact = {
    info: { id: "align", role: "user", parentID: "a1" },
    parts: [{ type: "text", text: "Task Alignment: PASS (todowrite)\n\nDeterministic pass." }],
  };
  const messages = [user("u1", "work"), assistant("a1", "done", "u1"), trace, assistant("a2", "next", "align")];
  assert.equal(isInjectedUser(trace), true);
  assert.equal(realUserAncestor(messages[3], messages)?.info.id, "u1");
});

test("compaction mode is compaction", () => {
  assert.equal(isCompaction(assistant("a1", "summary", "u1", { mode: "compaction" })), true);
});

test("assertFitsModeratorContext honors an explicit limit", () => {
  assert.doesNotThrow(() => assertFitsModeratorContext("abcd", 1));
  assert.throws(() => assertFitsModeratorContext("abcde", 1), /moderator context is 2 tokens and configured limit is 1/);
});

test("buildCaseState threads the explicit limit", () => {
  const input = { todos: [], previousResponse: "x".repeat(400), userMessages: ["work"], toolActivity: [], agentMode: "build" as const };
  assert.throws(() => buildCaseState(input, 1), /moderator context is/);
  assert.doesNotThrow(() => buildCaseState(input, 1_000_000));
});

test("isContextLimitError matches only the context failure", () => {
  assert.equal(isContextLimitError("moderator context is 9 tokens and configured limit is 4"), true);
  assert.equal(isContextLimitError("RequestExecutor.execute: HTTP transport failed"), false);
});
