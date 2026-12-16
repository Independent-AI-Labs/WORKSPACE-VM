import test from "node:test";
import assert from "node:assert/strict";
import {
  ANSWER_CONTINUATION_LINE,
  ANSWER_CONTINUATION_NOTE,
  CLASSIFIER_SYSTEM_PROMPT,
  CONTINUATION_LINE,
  CONTINUATION_NOTE,
  formatTodoList,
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
  assert.match(CLASSIFIER_SYSTEM_PROMPT, /"Ready for your test" after launching is an operator handoff, not complete/);
});

test("classifier prompt judges answer mode only on the answer", () => {
  assert.match(CLASSIFIER_SYSTEM_PROMPT, /Open build todos from earlier work are not remaining work/);
  assert.match(CLASSIFIER_SYSTEM_PROMPT, /grounded "I don't know" that names what would verify it/);
  assert.match(CLASSIFIER_SYSTEM_PROMPT, /latest real user message is a question and the response answers it/);
  assert.match(CLASSIFIER_SYSTEM_PROMPT, /with no next step -> AGENT_STALLED \/ NO_PROGRESS/);
});

test("permission to continue own work is a stall, not a user handoff", () => {
  assert.match(CLASSIFIER_SYSTEM_PROMPT, /merely asks permission to continue the agent's own remaining work, or offers to stop, is NOT a user handoff/);
  assert.match(CLASSIFIER_SYSTEM_PROMPT, /Inviting correction of a choice the agent already made and implemented is also NOT a user handoff/);
  assert.match(CLASSIFIER_SYSTEM_PROMPT, /A close that asks permission to proceed or offers to stop is a stall, not a handoff and not continuing/);
  assert.match(CLASSIFIER_SYSTEM_PROMPT, /Want me to proceed to the levelling slice, or stop here\?" with remaining work -> AGENT_STALLED \/ NO_PROGRESS/);
});

test("delivered work with caveats is complete and a verification source is not a handoff", () => {
  assert.match(CLASSIFIER_SYSTEM_PROMPT, /A delivered result with caveats or unverified details is still complete; caveats are not remaining work/);
  assert.match(CLASSIFIER_SYSTEM_PROMPT, /Work remains means open todos or an explicit not-done item for the current request, not caveats about delivered work/);
  assert.match(CLASSIFIER_SYSTEM_PROMPT, /Naming the file or check that would verify the answer is not a question to the user/);
});

test("todo list renders with status markers and omits when empty", () => {
  assert.equal(formatTodoList([]), "");
  assert.equal(
    formatTodoList([
      { content: "Strip tags", status: "in_progress" },
      { content: "Commit", status: "pending" },
      { content: "Audit greps", status: "completed" },
      { content: "Untitled" },
    ]),
    "Current todo list:\n- [~] Strip tags\n- [ ] Commit\n- [x] Audit greps\n- [ ] Untitled",
  );
});