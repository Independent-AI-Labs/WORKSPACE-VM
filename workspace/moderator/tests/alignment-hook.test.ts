import test from "node:test";
import assert from "node:assert/strict";
import { allChangesMoveToInProgress, parseProposedTodos } from "../src/alignment-hook.ts";
import type { TodoFact } from "../src/types.ts";

const base: TodoFact[] = [
  { content: "A", status: "pending", priority: "high" },
  { content: "B", status: "pending", priority: "low" },
];

test("deterministic pass accepts only status changes to in_progress", () => {
  assert.equal(allChangesMoveToInProgress(base, [
    { content: "A", status: "in_progress", priority: "high" },
    { content: "B", status: "in_progress", priority: "low" },
  ]), true);
  assert.equal(allChangesMoveToInProgress(base, [
    { content: "A", status: "in_progress", priority: "high" },
    { content: "B", status: "pending", priority: "low" },
  ]), true);
});

test("deterministic pass ignores the time that the todo timer keeps changing", () => {
  assert.equal(allChangesMoveToInProgress(
    [{ content: "\u23f37m [PAUSED] \u22c4 A", status: "pending" }],
    [{ content: "\u23f35m \u22c4 A", status: "in_progress" }],
  ), true);
});

test("deterministic pass rejects every other todo change", () => {
  assert.equal(allChangesMoveToInProgress(base, base), false);
  assert.equal(allChangesMoveToInProgress(base, [
    { content: "A", status: "completed", priority: "high" },
    { content: "B", status: "in_progress", priority: "low" },
  ]), false);
  assert.equal(allChangesMoveToInProgress(base, [
    { content: "A", status: "in_progress", priority: "low" },
    { content: "B", status: "in_progress", priority: "low" },
  ]), false);
  assert.equal(allChangesMoveToInProgress(base, [
    { content: "A", status: "in_progress", priority: "high" },
  ]), false);
  assert.equal(allChangesMoveToInProgress(base, [
    { content: "B", status: "in_progress", priority: "low" },
    { content: "A", status: "in_progress", priority: "high" },
  ]), false);
  assert.equal(allChangesMoveToInProgress(base, [
    { content: "A", status: "in_progress", priority: "high" },
    { content: "B", status: "in_progress", priority: "low" },
    { content: "C", status: "pending", priority: "low" },
  ]), false);
});

test("proposed todo parser keeps priority for deterministic comparison", () => {
  assert.deepEqual(parseProposedTodos([{ content: "A", status: "in_progress", priority: "high" }]), [
    { content: "A", status: "in_progress", priority: "high" },
  ]);
});
