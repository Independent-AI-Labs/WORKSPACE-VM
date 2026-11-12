import test from "node:test";
import assert from "node:assert/strict";
import {
  ANSWER_CONTINUATION_LINE,
  ANSWER_CONTINUATION_NOTE,
  CLASSIFIER_SYSTEM_PROMPT,
  CONTINUATION_LINE,
  CONTINUATION_NOTE,
  modeMessage,
  OPERATOR_LINE,
  rulingText,
  STATUS_AWAITING_USER,
  STATUS_COMPLETE,
  STATUS_USER_STOP,
  statusLine,
} from "../src/prompt.ts";

test("status line matches the verdict", () => {
  assert.equal(statusLine({ decision: "AGENT_COMPLETE", reasonCode: "WORK_COMPLETE" }, "build"), STATUS_COMPLETE);
  assert.equal(statusLine({ decision: "AGENT_STOPPED", reasonCode: "USER_STOP" }, "build"), STATUS_USER_STOP);
  assert.equal(statusLine({ decision: "AGENT_BLOCKED", reasonCode: "AWAITING_USER" }, "build"), STATUS_AWAITING_USER);
  assert.equal(statusLine({ decision: "AGENT_BLOCKED", reasonCode: "AWAITING_OPERATOR" }, "build"), OPERATOR_LINE);
  assert.equal(statusLine({ decision: "AGENT_CONTINUING", reasonCode: "WORK_REMAINS" }, "build"), CONTINUATION_LINE);
  assert.equal(statusLine({ decision: "AGENT_STALLED", reasonCode: "NO_PROGRESS" }, "build"), CONTINUATION_LINE);
});

test("answer mode uses the answer continuation line", () => {
  assert.equal(statusLine({ decision: "AGENT_CONTINUING", reasonCode: "WORK_REMAINS" }, "answer"), ANSWER_CONTINUATION_LINE);
  assert.equal(statusLine({ decision: "AGENT_STALLED", reasonCode: "NO_PROGRESS" }, "answer"), ANSWER_CONTINUATION_LINE);
});

test("mode messages separate answer and build judgment", () => {
  assert.match(modeMessage("answer"), /Judge only whether the question was answered/);
  assert.match(modeMessage("build"), /build mode/);
});

test("answer continuation note forbids implementation work", () => {
  assert.match(ANSWER_CONTINUATION_NOTE, /Do not perform implementation work/);
  assert.match(CONTINUATION_NOTE, /Continue the unfinished work/);
});

test("ruling footer names the classifier selector", () => {
  assert.equal(rulingText(STATUS_COMPLETE, "p/m"), `${STATUS_COMPLETE}\n\nClassifier Decision (m)`);
  assert.equal(rulingText(OPERATOR_LINE, ""), `${OPERATOR_LINE}\n\nSystem Decision`);
});

test("operator handoff excludes commands the agent can run itself", () => {
  assert.match(CLASSIFIER_SYSTEM_PROMPT, /shell command, git commit, retry, test, build, or file edit that the agent can run itself is not an operator handoff/);
  assert.match(CLASSIFIER_SYSTEM_PROMPT, /Retry: git commit -F msg\." -> AGENT_CONTINUING \/ WORK_REMAINS/);
});

test("classifier prompt judges answer mode only on the answer", () => {
  assert.match(CLASSIFIER_SYSTEM_PROMPT, /Open build todos from earlier work are not remaining work/);
  assert.match(CLASSIFIER_SYSTEM_PROMPT, /grounded "I don't know" that names what would verify it/);
  assert.match(CLASSIFIER_SYSTEM_PROMPT, /latest real user message is a question and the response answers it/);
  assert.match(CLASSIFIER_SYSTEM_PROMPT, /with no next step -> AGENT_STALLED \/ NO_PROGRESS/);
});