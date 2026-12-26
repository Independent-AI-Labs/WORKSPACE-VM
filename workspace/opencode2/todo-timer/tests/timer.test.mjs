import test from "node:test"
import assert from "node:assert/strict"
import { applyElapsed, formatElapsed, stripElapsed, updateTimers } from "../dist/timer.js"
import { applyTodos } from "../dist/index.js"

test("stripElapsed removes an existing suffix", () => {
  assert.equal(stripElapsed("Write tests (2h 5m)"), "Write tests")
})

test("formatElapsed renders minutes and hours", () => {
  assert.equal(formatElapsed(90000), "1m")
  assert.equal(formatElapsed(7500000), "2h 5m")
})

test("updateTimers tracks start and completion", () => {
  const timers = new Map()
  const started = updateTimers([{ content: "Task", status: "in_progress", id: "t1" }], timers, 1000)
  assert.equal(started[0].content, "Task (0m)")
  const done = updateTimers([{ content: "Task", status: "completed", id: "t1" }], timers, 121000)
  assert.equal(done[0].content, "Task (2m)")
})

test("applyTodos rewrites tool input", () => {
  const input = { todos: [{ content: "One", status: "pending", id: "a" }] }
  assert.equal(applyTodos(input, new Map(), 5000), true)
  assert.equal(input.todos[0].content, "One (0m)")
})

test("applyElapsed replaces elapsed suffix", () => {
  const item = applyElapsed({ content: "Task (1m)", status: "pending" }, { startedAt: 0 }, 120000)
  assert.equal(item.content, "Task (2m)")
})
