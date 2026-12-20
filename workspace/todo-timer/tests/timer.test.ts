import test from "node:test";
import assert from "node:assert/strict";
import { formatDuration, formatTodoContent, isFrozenStatus, normalizeBase, parseDuration, parseElapsedMinutes, parseSuffixMinutes } from "../src/timer.ts";

test("formats elapsed durations with minute, hour, and day units", () => {
  assert.equal(formatDuration(0), "0m");
  assert.equal(formatDuration(15), "15m");
  assert.equal(formatDuration(75), "1h 15m");
  assert.equal(formatDuration(2 * 1440 + 60), "2d 1h");
  assert.equal(formatDuration(2 * 1440 + 75), "2d 1h 15m");
});

test("prefixes an hourglass timer before the todo text", () => {
  assert.equal(formatTodoContent("TODO text", 15), "⏳15m ⋄ TODO text");
  assert.equal(formatTodoContent("TODO text.", 15), "⏳15m ⋄ TODO text");
  assert.equal(formatTodoContent("TODO text. [⏳1h 15m]", 75), "⏳1h 15m ⋄ TODO text");
});

test("normalizes matching text independently of the elapsed timer", () => {
  assert.equal(normalizeBase("TODO text"), "TODO text");
  assert.equal(normalizeBase("⏳15m ⋄ TODO text"), "TODO text");
  assert.equal(normalizeBase("[\u23f315m] TODO text"), "TODO text");
  assert.equal(normalizeBase("TODO text. [\u23f315m]"), "TODO text");
  assert.equal(parseElapsedMinutes("⏳15m ⋄ TODO text"), 15);
  assert.equal(parseElapsedMinutes("[\u23f315m] TODO text"), 15);
  assert.equal(parseElapsedMinutes("TODO text. [\u23f315m]"), 15);
  assert.equal(parseSuffixMinutes("TODO text. [\u23f315m]"), 15);
  assert.equal(parseElapsedMinutes("⏳2d 1h ⋄ TODO text"), 2 * 1440 + 60);
  assert.equal(parseElapsedMinutes("[" + "\u23f3" + "2d 1h] TODO text"), 2 * 1440 + 60);
  assert.equal(parseElapsedMinutes("TODO text"), undefined);
  assert.equal(parseDuration("bad"), undefined);
});

test("completed and cancelled todos are frozen", () => {
  assert.equal(isFrozenStatus("completed"), true);
  assert.equal(isFrozenStatus("cancelled"), true);
  assert.equal(isFrozenStatus("in_progress"), false);
});
