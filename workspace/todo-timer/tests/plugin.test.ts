import test from "node:test";
import assert from "node:assert/strict";
import { createTodoTimer, newestMessageTime, type TimeChange, type TimerClient, type TimerMessage, type TodoItem } from "../src/plugin.ts";

const NOW = 1_800_000_000_000;

function memory(initial: TodoItem[] = [], messages: TimerMessage[] = []) {
  const state = {
    todos: initial.map((todo) => ({ ...todo })),
    messages,
    saves: [] as TimeChange[][],
  };
  const client: TimerClient = {
    session: {
      async todo() { return { data: state.todos.map((todo) => ({ ...todo })) }; },
      async messages() { return { data: state.messages }; },
    },
  };
  const timer = createTodoTimer({
    client,
    sessionID: "s1",
    async save(sessionID, changes) {
      assert.equal(sessionID, "s1");
      state.saves.push(changes);
      for (const { position, before, after } of changes) {
        const todo = state.todos[position];
        if (todo?.content === before) todo.content = after;
      }
    },
    now: () => NOW,
    schedule: false,
  });
  return { state, timer };
}

const OLD_MESSAGE: TimerMessage[] = [{ info: { time: { created: NOW - 6 * 60_000 } } }];

test("todowrite hook prefixes the hourglass timer and preserves matching names", async () => {
  const { timer } = memory();
  const args: Record<string, unknown> = { todos: [{ content: "Finish parser", status: "in_progress", priority: "high" }] };
  await timer.hooks["tool.execute.before"]({ sessionID: "s1", args }, { args });
  assert.deepEqual(args.todos, [{ content: "⏳0m ⋄ Finish parser", status: "in_progress", priority: "high" }]);
  const second: Record<string, unknown> = { todos: [{ content: "Finish parser", status: "in_progress" }] };
  await timer.hooks["tool.execute.before"]({ sessionID: "s1", args: second }, { args: second });
  assert.equal((second.todos as TodoItem[])[0]?.content, "⏳0m ⋄ Finish parser");
});

test("minute tick advances active todos and persists content", async () => {
  const { state, timer } = memory([{ content: "⏳0m ⋄ Task", status: "in_progress" }], [{ info: { time: { created: NOW - 60_000 } } }]);
  await timer.tick();
  assert.equal(state.todos[0]?.content, "⏳1m ⋄ Task");
  assert.deepEqual(state.saves, [[{ position: 0, before: "⏳0m ⋄ Task", after: "⏳1m ⋄ Task" }]]);
});

test("a stalled session pauses open todos once and keeps their time", async () => {
  const { state, timer } = memory([
    { content: "⏳5m ⋄ Task", status: "in_progress" },
    { content: "⏳3m ⋄ Done", status: "completed" },
  ], OLD_MESSAGE);
  await timer.tick();
  await timer.tick();
  assert.deepEqual(state.todos.map((todo) => todo.content), ["⏳5m [PAUSED] ⋄ Task", "⏳3m ⋄ Done"]);
  assert.equal(state.saves.length, 1);
});

test("resumed work clears the paused mark at once without adding a minute", async () => {
  const { state, timer } = memory([{ content: "⏳5m [PAUSED] ⋄ Task", status: "in_progress" }], OLD_MESSAGE);
  timer.hooks.event({ type: "session.status", properties: { sessionID: "s1", status: { type: "busy" } } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(state.todos[0]?.content, "⏳5m ⋄ Task");
  await timer.tick();
  assert.equal(state.todos[0]?.content, "⏳6m ⋄ Task");
});

test("todowrite hook drops a paused mark that the agent copied", async () => {
  const { timer } = memory();
  const args: Record<string, unknown> = { todos: [{ content: "⏳5m [PAUSED] ⋄ Task", status: "in_progress" }] };
  await timer.hooks["tool.execute.before"]({ sessionID: "s1", args }, { args });
  assert.equal((args.todos as TodoItem[])[0]?.content, "⏳5m ⋄ Task");
});

test("recent message keeps timer active without busy status", async () => {
  const { state, timer } = memory([{ content: "⏳5m ⋄ Task", status: "in_progress" }], [{ info: { time: { created: NOW - 4 * 60_000 } } }]);
  await timer.tick();
  assert.equal(state.todos[0]?.content, "⏳6m ⋄ Task");
});

test("busy status advances even when messages are old", async () => {
  const { state, timer } = memory([{ content: "⏳0m ⋄ Task", status: "pending" }], [{ info: { time: { created: NOW - 60 * 60_000 } } }]);
  timer.hooks.event({ type: "session.status", properties: { sessionID: "s1", status: { type: "busy" } } });
  await timer.tick();
  assert.equal(state.todos[0]?.content, "⏳1m ⋄ Task");
});

test("completed todos freeze while other todos advance", async () => {
  const { state, timer } = memory([
    { content: "⏳15m ⋄ Done", status: "completed" },
    { content: "⏳2m ⋄ Active", status: "in_progress" },
  ], [{ info: { time: { created: NOW } } }]);
  await timer.tick();
  assert.equal(state.todos[0]?.content, "⏳15m ⋄ Done");
  assert.equal(state.todos[1]?.content, "⏳3m ⋄ Active");
});

test("renamed todo starts from zero while matching name keeps elapsed time", async () => {
  const { state, timer } = memory([{ content: "⏳15m ⋄ Task", status: "in_progress" }], [{ info: { time: { created: NOW } } }]);
  await timer.tick();
  assert.equal(state.todos[0]?.content, "⏳16m ⋄ Task");
  const args: Record<string, unknown> = { todos: [{ content: "New task", status: "pending" }] };
  await timer.hooks["tool.execute.before"]({ sessionID: "s1", args }, { args });
  assert.equal((args.todos as TodoItem[])[0]?.content, "⏳0m ⋄ New task");
});

test("newest message uses the maximum created timestamp", () => {
  assert.equal(newestMessageTime([
    { info: { time: { created: 10 } } },
    { info: { time: { created: 30 } } },
    { info: { time: { created: 20 } } },
  ]), 30);
});
