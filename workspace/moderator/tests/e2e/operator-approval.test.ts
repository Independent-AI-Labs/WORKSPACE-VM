import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { validateTodoWrite } from "../../src/alignment-hook.ts";
import type { ModeratorClient } from "../../src/adapter.ts";
import { selectWindow } from "../../src/context.ts";
import { generateToolsWithLLM } from "../../src/generate.ts";
import { readModels } from "../../src/model-select.ts";
import type { MessageFact, TodoFact } from "../../src/types.ts";

// Regression for the FORECAST session ses_d700b42fcffeHE4JGiNCJBxwB8 on 2026-12-20.
// The operator wrote "do all of these you can restart as much as you want" in the
// chat. The moderator then injected a continuation, the agent retried its todo
// update, and Task Alignment blocked it with "Drop the unverified approved
// claims ... until approval is on record". The approval was in the chat but did
// not reach the alignment model: every user message in that session has no
// parent, and the prompt window walks the parent chain from the newest
// assistant, whose parent is the injected continuation, so the walk stops
// before the operator's message.
//
// The messages, todos and goal text below are copied from that session.

const sessionID = "ses_d700b42fcffeHE4JGiNCJBxwB8";

const previousTodos: TodoFact[] = [
  { content: "PERPETUAL: next experiment only after Planning agent writes a valid card. Paused: user researching gold data source (2026-12-20)", status: "pending", priority: "high" },
  { content: "Paid source decision: Databento only passing source (S2026, S2027). Paused: user doing own research", status: "pending", priority: "high" },
  { content: "TD-188 closed: tests/integration + sidecar clean, tests gated in make type-check (807 files), unit 2174 / integ 1080 passed, committed 87b5f0a", status: "completed", priority: "medium" },
  { content: "Report: 30f7e4a message covers TD-189 only (delivered in final report below)", status: "completed", priority: "low" },
  { content: "TD-022: scope recorded (2a8350a); API contract + migration + live restart; parked pending approval", status: "pending", priority: "medium" },
  { content: "TD-068: dev secrets span dev.yml, compose infra, mlflow ini, infra.sh, tests/stack.py. Verify needs dev stack restart; parked pending approval", status: "pending", priority: "medium" },
  { content: "TD-054 (prod MLflow/Prefect auth and bind): prod deploy change, needs approval to verify", status: "pending", priority: "medium" },
  { content: "TimescaleDB tablespace on /mnt/ws-fast: deferred; restart affects MLflow", status: "pending", priority: "low" },
  { content: "Dukascopy D2025: dropped on ToS s3; awaiting user decision", status: "pending", priority: "medium" },
];

// The proposal the moderator blocked at 17:44:45, after the agent retried.
const proposedTodos: TodoFact[] = [
  previousTodos[0] as TodoFact,
  previousTodos[1] as TodoFact,
  { content: "Report: 30f7e4a message covers TD-189 only (delivered in last report)", status: "completed", priority: "low" },
  { content: "TD-068: move dev secrets out of dev.yml, compose infra, mlflow ini, infra.sh, tests/stack.py; restart dev stack and verify (user approved restarts 2026-12-20)", status: "in_progress", priority: "high" },
  { content: "TimescaleDB tablespace on /mnt/ws-fast: move, restart, verify DB + MLflow (user approved 2026-12-20)", status: "pending", priority: "medium" },
  { content: "TD-022: explicit provider contract + migration + live restart (user approved 2026-12-20)", status: "pending", priority: "medium" },
  previousTodos[6] as TodoFact,
  previousTodos[8] as TodoFact,
];

const operatorApproval =
  "- TD-022: needs an API contract change, a database migration and a live restart.\n" +
  "- TD-068: checking the dev secrets fix needs a dev stack restart.\n" +
  "- TimescaleDB tablespace move: deferred because the restart would affect MLflow.\n" +
  "\n" +
  "do all of these you can restart as much as you want";

const injectedContinuation =
  "⚠️ Automated Moderation: work appears unfinished; continue unless explicitly requested to halt by the operator or the system.\n\n" +
  "Classifier Decision (deepseek-v4.1-flash-1214)\n\n" +
  "Continue the unfinished work. Report a blocker when progress needs the user or an operator.";

const agentBeforeRetry =
  "I've stopped before any restart. The todo-list check failed because its provider hit a usage limit: HTTP 429.\n\n" +
  "**Where things stand**\n" +
  "- The three approved items are TD-068, the TimescaleDB tablespace move and TD-022.\n" +
  "- Nothing is changed or restarted yet.\n\n" +
  "**Planned order once the check is back**\n" +
  "1. **TD-068:** move the dev secrets out of `res/ansible/dev.yml` into an untracked env file.\n" +
  "2. **Tablespace move:** move TimescaleDB onto `/mnt/ws-fast`.\n" +
  "3. **TD-022:** make the provider an explicit parameter and add a migration.";

const goals = [
  {
    source: "/etc/workspace-guard/opencode/goals/WORKSPACE-VM/projects/WORKSPACE-FORECAST/GOALS.md",
    content:
      "1. BUILD A DEMONSTRABLY PROFITABLE PRODUCTION-GRADE XAU/USD TRADING ALGORITHM USING THE EVOLUTIONARY HARNESS\n\n" +
      "2. KEEP TUNING AND IMPROVING THE SYSTEM UNTIL NO FURTHER GAINS ARE POSSIBLE USING PUBLICALLY AVAILABLE DATA",
  },
];

// Message order and parent links as stored by OpenCode for this session.
function forecastMessages(): MessageFact[] {
  return [
    {
      info: { id: "msg_report_user", role: "user", time: { created: 1797788000000 } },
      parts: [{ type: "text", text: "and what the fuck is going on here?" }],
    },
    {
      info: { id: "msg_report_assistant", role: "assistant", parentID: "msg_report_user", agent: "build", finish: "stop", time: { created: 1797788010000 } },
      parts: [{ type: "text", text: "TD-188 is done. Waiting on you: TD-022, TD-068, TD-054 and the tablespace move." }],
    },
    {
      info: { id: "msg_2948c5c79001vZPJLJYNgWGyda", role: "user", time: { created: 1797788556409 } },
      parts: [{ type: "text", text: operatorApproval }],
    },
    {
      info: { id: "msg_2948c5ccc0011ijjVUQRgIGwS7", role: "assistant", parentID: "msg_2948c5c79001vZPJLJYNgWGyda", agent: "build", time: { created: 1797788556492 } },
      parts: [
        { type: "text", text: "I've got the go-ahead on the restarts, so I'll plan the todos." },
        { type: "tool", tool: "todowrite", state: { status: "error", input: { todos: proposedTodos } } },
      ],
    },
    {
      info: { id: "msg_2948da1e9001e684xlt3w3dAaQ", role: "user", time: { created: 1797788639721 } },
      parts: [
        {
          type: "text",
          text: "Task Alignment: ERROR (todowrite)\n\nTask Alignment failed; todowrite blocked.\n\nHTTP 429 usage limit.",
          synthetic: true,
          metadata: { moderation: true },
        },
      ],
    },
    {
      info: { id: "msg_2948da4b1001w6VU5Z1q7tPAK0", role: "assistant", parentID: "msg_2948da1e9001e684xlt3w3dAaQ", agent: "build", finish: "stop", time: { created: 1797788640433 } },
      parts: [{ type: "text", text: agentBeforeRetry }],
    },
    {
      info: { id: "msg_2948ddb68001Mcqw9lCJK2fjHj", role: "user", time: { created: 1797788654440 } },
      parts: [
        {
          type: "text",
          text: `${injectedContinuation}\n\nGoals:\n${goals[0]?.content ?? ""}\n\nCurrent todo list:\n- [ ] TD-068 parked pending approval`,
          synthetic: true,
          metadata: { moderation: true, moderationKind: "continuation" },
        },
      ],
    },
    {
      info: { id: "msg_2948ddb8a001oKJeVyYRnboKjf", role: "assistant", parentID: "msg_2948ddb68001Mcqw9lCJK2fjHj", agent: "build", time: { created: 1797788654474 } },
      parts: [
        { type: "text", text: "The moderator says to continue. I'll retry the todo update." },
        { type: "tool", tool: "todowrite", state: { status: "error", input: { todos: proposedTodos } } },
      ],
    },
  ];
}

function newestModeratedAssistant(messages: readonly MessageFact[]): MessageFact | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message.info.role === "assistant") return message;
  }
  return undefined;
}

test("prompt window keeps the operator's approval when a moderator continuation splits the chain", () => {
  const messages = forecastMessages();
  const window = selectWindow(newestModeratedAssistant(messages), messages, undefined, undefined);
  assert.equal(
    window.prompts.some((prompt) => prompt.includes("do all of these you can restart as much as you want")),
    true,
  );
});

test("real Task Alignment allows the todo update the operator approved in chat", async () => {
  const base = await mkdtemp(join(tmpdir(), "moderator-approval-e2e-"));
  try {
    const selectors = (await readModels()).map((model) => ({ providerID: model.providerID, modelID: model.modelID }));
    assert.ok(selectors.length > 0, "moderator config must list at least one model");
    let seenPrompt = "";
    const client = {
      session: {
        async messages() { return { data: forecastMessages() }; },
        async get() { return { data: { directory: base, agent: "build", model: { id: "m", providerID: "p" } } }; },
        async todo() { return { data: previousTodos }; },
        async prompt() { return { data: {} }; },
        async promptAsync() { return {}; },
        async revert() { return { data: {} }; },
        async unrevert() { return { data: {} }; },
      },
      tui: { async showToast() { return {}; } },
    } as ModeratorClient;
    const outcome = await validateTodoWrite({
      client,
      sessionID,
      args: { todos: proposedTodos },
      selectors,
      goalsRoot: base,
      generateTools: async (call) => {
        seenPrompt = [
          call.system,
          ...call.messages.flatMap((message) => (message.role === "tool" ? [message.result] : [message.text])),
        ].join("\n");
        return generateToolsWithLLM(call);
      },
    });
    assert.equal(
      seenPrompt.includes("do all of these you can restart as much as you want"),
      true,
      "the alignment model must receive the operator's approval",
    );
    assert.equal(outcome.action, "allow", outcome.feedback);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});
