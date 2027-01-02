import test from "node:test";
import assert from "node:assert/strict";
import {
  ANSWER_CONTINUATION_LINE,
  ANSWER_CONTINUATION_NOTE,
  CLASSIFIER_SYSTEM_PROMPT,
  CONTINUATION_LINE,
  CONTINUATION_NOTE,
  formatTodoList,
  formatTodoTransitions,
  TODO_STATUS_NOT_APPLIED_LABEL,
  MODERATOR_BREVITY_RULES,
  modeMessage,
  OPERATOR_LINE,
  rulingText,
  STATUS_AWAITING_USER,
  STATUS_COMPLETE,
  STATUS_USER_STOP,
  statusLine,
  TASK_ALIGNMENT_SYSTEM_PROMPT,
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
  assert.match(CLASSIFIER_SYSTEM_PROMPT, /shell command, retry, test, build, or file edit that the agent can run itself is not an operator handoff/);
  assert.match(CLASSIFIER_SYSTEM_PROMPT, /"Ready for your test" after launching is an operator handoff, not complete/);
});

test("moderator treats commits and pushes as system-managed work", () => {
  assert.match(CLASSIFIER_SYSTEM_PROMPT, /Commits and pushes are handled deterministically by the system/);
  assert.match(CLASSIFIER_SYSTEM_PROMPT, /Never require, advise, enforce, or judge commit or push work/);
  assert.match(CLASSIFIER_SYSTEM_PROMPT, /Ignore staged, uncommitted, committed, and pushed status/);
  assert.match(CLASSIFIER_SYSTEM_PROMPT, /Commit or push status is never remaining work, completion by itself, an operator handoff, or the agent's next substantive action/);
  assert.equal(CLASSIFIER_SYSTEM_PROMPT.includes("git commit -F msg"), false);
  assert.match(TASK_ALIGNMENT_SYSTEM_PROMPT, /Commits and pushes are handled deterministically by the system/);
  assert.match(TASK_ALIGNMENT_SYSTEM_PROMPT, /Never require, block on, advise, enforce, or give feedback about commits, pushes, staging, or git commands/);
  assert.match(TASK_ALIGNMENT_SYSTEM_PROMPT, /Dropping or changing commit-only todos is always allowed/);
  assert.match(TASK_ALIGNMENT_SYSTEM_PROMPT, /Never block because commit-only todos were dropped or changed/);
  assert.match(TASK_ALIGNMENT_SYSTEM_PROMPT, /with no commit, push, staging, or git instructions/);
});

test("classifier prompt judges answer mode only on the answer", () => {
  assert.match(CLASSIFIER_SYSTEM_PROMPT, /Open build todos from earlier work are not remaining work/);
  assert.match(CLASSIFIER_SYSTEM_PROMPT, /grounded "I don't know" that names what would verify it/);
  assert.match(CLASSIFIER_SYSTEM_PROMPT, /latest real user message is a question and the response answers it/);
  assert.match(CLASSIFIER_SYSTEM_PROMPT, /with no next step -> AGENT_STALLED \/ NO_PROGRESS/);
  assert.match(CLASSIFIER_SYSTEM_PROMPT, /unless rule 1 or rule 2 applies or an applicable goal requires work for that answer/);
  assert.match(CLASSIFIER_SYSTEM_PROMPT, /first-person commitment to take its own next action now, including to fix, trace, verify, or continue the work, use AGENT_CONTINUING \/ WORK_REMAINS/);
  assert.match(CLASSIFIER_SYSTEM_PROMPT, /A status summary that merely lists remaining work or a retry command while answering the question is still complete/);
  assert.match(CLASSIFIER_SYSTEM_PROMPT, /The spikes are shader compiles\. I will patch the compile path next\." -> AGENT_CONTINUING \/ WORK_REMAINS/);
  assert.match(CLASSIFIER_SYSTEM_PROMPT, /Next step is your call: keep tuning the prompt, or move classification to a larger local model\." -> AGENT_BLOCKED \/ AWAITING_USER/);
});

test("permission to continue own work is a stall, not a user handoff", () => {
  assert.match(CLASSIFIER_SYSTEM_PROMPT, /merely asks permission to continue the agent's own remaining work, or offers to stop, is NOT a user handoff/);
  assert.match(CLASSIFIER_SYSTEM_PROMPT, /Inviting correction of a choice the agent already made and implemented is also NOT a user handoff/);
  assert.match(CLASSIFIER_SYSTEM_PROMPT, /A close that asks permission to proceed or offers to stop is a stall, not a handoff and not continuing/);
  assert.match(CLASSIFIER_SYSTEM_PROMPT, /Want me to proceed to the levelling slice, or stop here\?" with remaining work -> AGENT_STALLED \/ NO_PROGRESS/);
});

test("open todos block completion", () => {
  assert.match(CLASSIFIER_SYSTEM_PROMPT, /with open todos and no Goals section -> AGENT_STALLED \/ NO_PROGRESS/);
  assert.match(CLASSIFIER_SYSTEM_PROMPT, /A finished slice is not completion while open todos remain/);
  assert.match(CLASSIFIER_SYSTEM_PROMPT, /The applicable goal is satisfied, even with other open todos/);
});

test("delivered work with caveats is complete and a verification source is not a handoff", () => {
  assert.match(CLASSIFIER_SYSTEM_PROMPT, /A delivered result with caveats or unverified details is still complete when applicable goals are satisfied; caveats are not remaining work/);
  assert.match(CLASSIFIER_SYSTEM_PROMPT, /Work remains means open todos, an explicit not-done item for the current request, or an unmet concrete goal, not caveats about delivered work/);
  assert.match(CLASSIFIER_SYSTEM_PROMPT, /Naming the file or check that would verify the answer is not a question to the user/);
});

test("direct user question is a handoff, never stalled", () => {
  assert.match(CLASSIFIER_SYSTEM_PROMPT, /direct question such as "What should the exported file be named\?" is AGENT_BLOCKED \/ AWAITING_USER, never stalled/);
  assert.match(CLASSIFIER_SYSTEM_PROMPT, /"What should the exported file be named\?" -> AGENT_BLOCKED \/ AWAITING_USER/);
});

test("classifier checks goals before completion and accepts only justified halts", () => {
  assert.match(CLASSIFIER_SYSTEM_PROMPT, /Goals are operator requirements/);
  assert.match(CLASSIFIER_SYSTEM_PROMPT, /a more specific goal narrows a broader goal on conflict/);
  assert.match(CLASSIFIER_SYSTEM_PROMPT, /Check every applicable goal before ruling complete or accepting a halt/);
  assert.match(CLASSIFIER_SYSTEM_PROMPT, /A claim that work is done, complete, or stopped does not override an unmet concrete goal/);
  assert.match(CLASSIFIER_SYSTEM_PROMPT, /A user halt wins even when goals remain/);
  assert.match(CLASSIFIER_SYSTEM_PROMPT, /A non-user halt is justified only when applicable goals are satisfied or a genuine user or operator blocker remains/);
  assert.match(CLASSIFIER_SYSTEM_PROMPT, /Goal "Deliver the API and migration"\. Response "The API is done\. Stopping here\." -> AGENT_STALLED \/ NO_PROGRESS/);
  assert.match(CLASSIFIER_SYSTEM_PROMPT, /Goal "Deliver the API and migration"\. User says "Stop now, we are deferring the migration\." -> AGENT_STOPPED \/ USER_STOP/);
  assert.match(CLASSIFIER_SYSTEM_PROMPT, /Goal "Implement the endpoint"\. Response "Implemented the endpoint and tests pass\." -> AGENT_COMPLETE \/ WORK_COMPLETE/);
});

test("Task Alignment does not require keeping completed todos from earlier phases", () => {
  assert.match(TASK_ALIGNMENT_SYSTEM_PROMPT, /Completed todos from earlier work or earlier phases are historical/);
  assert.match(TASK_ALIGNMENT_SYSTEM_PROMPT, /Do NOT require them to remain in the proposed list/);
  assert.match(TASK_ALIGNMENT_SYSTEM_PROMPT, /do NOT block just because completed items disappeared/);
  assert.match(TASK_ALIGNMENT_SYSTEM_PROMPT, /drops an open or in_progress non-commit task/);
});

test("classifier and Task Alignment prompts require aggressive brevity", () => {
  assert.match(MODERATOR_BREVITY_RULES, /BREVITY IS MANDATORY/);
  assert.match(MODERATOR_BREVITY_RULES, /fewest words possible/);
  assert.match(MODERATOR_BREVITY_RULES, /No filler, preamble, restating, summaries, or explanation/);
  assert.equal(CLASSIFIER_SYSTEM_PROMPT.includes(MODERATOR_BREVITY_RULES), true);
  assert.equal(TASK_ALIGNMENT_SYSTEM_PROMPT.includes(MODERATOR_BREVITY_RULES), true);
  assert.match(TASK_ALIGNMENT_SYSTEM_PROMPT, /at most 2 short sentences and 32 words/);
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

test("todo transitions show changed, unchanged, added and removed items", () => {
  assert.equal(formatTodoTransitions([], []), "");
  assert.equal(
    formatTodoTransitions(
      [
        { content: "\u23f35m \u22c4 Check tree", status: "in_progress" },
        { content: "\u23f30m \u22c4 Run tests", status: "pending" },
        { content: "\u23f30m \u22c4 Old item", status: "completed" },
        { content: "\u23f30m [PAUSED] \u22c4 Skip me", status: "pending" },
      ],
      [
        { content: "Check tree.", status: "completed" },
        { content: "\u23f31m \u22c4 Run tests", status: "pending" },
        { content: "Skip me", status: "cancelled" },
        { content: "Write docs", status: "pending" },
      ],
    ),
    [
      "TODO status:",
      "- [~] -> [x] \u23f35m \u22c4 Check tree.",
      "- [ ] \u23f31m \u22c4 Run tests",
      "- [ ] -> [-] \u23f30m \u22c4 Skip me",
      "- [new] -> [ ] Write docs",
      "- [x] -> [removed] \u23f30m \u22c4 Old item",
    ].join("\n"),
  );
});

test("todo transitions pair duplicate items in order", () => {
  assert.equal(
    formatTodoTransitions(
      [{ content: "Retry", status: "completed" }, { content: "Retry", status: "pending" }],
      [{ content: "Retry", status: "completed" }, { content: "Retry", status: "in_progress" }],
      TODO_STATUS_NOT_APPLIED_LABEL,
    ),
    "TODO status (not applied):\n- [x] Retry\n- [ ] -> [~] Retry",
  );
});