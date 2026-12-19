import test from "node:test";
import assert from "node:assert/strict";
import { formatThinkingTokens, sidebarStatusLine } from "../src/tui-status.ts";

test("thinking token counts format with singular and grouped thousands", () => {
  assert.equal(formatThinkingTokens(0), "0 thinking tokens");
  assert.equal(formatThinkingTokens(1), "1 thinking token");
  assert.equal(formatThinkingTokens(1234), "1,234 thinking tokens");
  assert.equal(formatThinkingTokens(-5), "0 thinking tokens");
  assert.equal(formatThinkingTokens(Number.NaN), "0 thinking tokens");
  assert.equal(formatThinkingTokens(12.9), "12 thinking tokens");
});

test("sidebar shows in-progress indicator and live thinking tokens", () => {
  assert.equal(
    sidebarStatusLine({ type: "busy" }, 0),
    "● In progress · 0 thinking tokens",
  );
  assert.equal(
    sidebarStatusLine({ type: "busy" }, 42),
    "● In progress · 42 thinking tokens",
  );
  assert.equal(
    sidebarStatusLine({ type: "busy" }, 4200),
    "● In progress · 4,200 thinking tokens",
  );
});

test("sidebar shows retry attempt and hides when idle", () => {
  assert.equal(
    sidebarStatusLine({ type: "retry", attempt: 2 }, 99),
    "↻ Retrying (attempt 2) · 99 thinking tokens",
  );
  assert.equal(sidebarStatusLine({ type: "idle" }, 99), undefined);
  assert.equal(sidebarStatusLine(undefined, 99), undefined);
});
