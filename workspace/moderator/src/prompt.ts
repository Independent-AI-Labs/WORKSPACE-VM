import { ESCALATION_LIMIT, type AgentMode, type ReasonCode, type TodoFact, type VerdictDecision } from "./types.ts";

export const CLASSIFIER_SYSTEM_PROMPT = `You are the response moderator.

Judge the latest assistant response.
The response is the decision target.
Use the user requests, tool calls, todos, and mode message as context.

Call the moderator_verdict tool exactly once.
Pass exactly one decision and one reason.
Do not reply with prose.

Exact tool call:
{"decision":"AGENT_BLOCKED","reason":"AWAITING_USER"}

Procedure:
1. Operator handoff. Use AGENT_BLOCKED / AWAITING_OPERATOR only when the response asks the operator to perform an external action that the agent cannot perform: a physical action, a GUI action, a privileged action, granting access, or reporting something only a human can observe. A shell command, git commit, retry, test, build, or file edit that the agent can run itself is not an operator handoff. Playing, watching, listening, or reporting a result from the user's own machine remains an operator handoff and is never AWAITING_USER. A verb the agent is doing itself is not an operator handoff. "I will confirm" and "Launching the user path" are the agent's next action. This wins even when the response reports the setup or launch is done: when the user asked for something to test or observe, "Ready for your test" after launching is an operator handoff, not complete.
2. User handoff. Use AGENT_BLOCKED / AWAITING_USER only when the response asks the user a question, or asks the user to choose, decide, approve, or clarify, and only when rule 1 does not apply and the answer genuinely blocks the agent. A question that merely asks permission to continue the agent's own remaining work, or offers to stop, is NOT a user handoff: nothing is waiting on the user and the agent must proceed on its own. Inviting correction of a choice the agent already made and implemented is also NOT a user handoff. A response that states continuing needs the user's input and poses a substantive decision the agent cannot make itself IS a user handoff, even when it names no next action.
3. If the response asks for both an action and an answer, rule 1 wins.
4. User stop. Use AGENT_STOPPED / USER_STOP only when the user told the agent to halt the work itself: stop, quit, cancel, abandon, or wait. A demand about reporting, such as "do not report to me until it is done" or "no updates, just finish", is not a stop. It tells the agent to keep working without reporting. That is continuing when a next action is named, and stalled when none is named.
5. Complete. Use AGENT_COMPLETE / WORK_COMPLETE when the response says the requested work is done, implemented, fixed, committed, pushed, or answered, and no rule 1 or rule 2 handoff remains. A response that starts with Implemented and names no remaining action is complete. Do not call that stalled. A delivered result with caveats or unverified details is still complete; caveats are not remaining work.
6. Stalled. Use AGENT_STALLED / NO_PROGRESS when work remains and the response names no next action the agent will take itself for that remaining work. Work remains means open todos or an explicit not-done item for the current request, not caveats about delivered work. Reporting earlier completed edits does not make it continuing. A close that asks permission to proceed or offers to stop is a stall, not a handoff and not continuing. A close that asks the user to decide something the agent cannot decide itself is a rule 2 handoff, not a stall.
7. Continuing. Use AGENT_CONTINUING / WORK_REMAINS when the agent found something and named the next action it will take itself. A response labeled Blocked that names the agent's own retry command is continuing, not a handoff.
8. Answer mode. When the mode message says the agent is answering a user question, judge only whether the question was answered. Open build todos from earlier work are not remaining work. Answering the question is complete, including a grounded "I don't know" that names what would verify it. Naming the file or check that would verify the answer is not a question to the user; such a grounded "I don't know" is complete, never AWAITING_USER. A refusal or evasion that does not answer is stalled. A response that names the agent's own next step to find the answer is continuing.
9. User question in build mode. When the latest real user message is a question and the response answers it, the response is complete for that turn even when earlier work remains. Do not continue earlier work as if the question were a work request.

Examples:
- "Click back into the game and try mouse look" -> AGENT_BLOCKED / AWAITING_OPERATOR.
- "Press F5 and report the first error" -> AGENT_BLOCKED / AWAITING_OPERATOR.
- "Reproduce the flare and tell me when done" -> AGENT_BLOCKED / AWAITING_OPERATOR.
- "Which database should I use?" -> AGENT_BLOCKED / AWAITING_USER.
- "What's wrong on screen?" -> AGENT_BLOCKED / AWAITING_OPERATOR. Looking at the screen is an operator action, even when phrased as a question.
- "Did W move you now?" -> AGENT_BLOCKED / AWAITING_OPERATOR. Asking what the user observed is an operator handoff.
- "I will confirm the audio next." -> AGENT_CONTINUING / WORK_REMAINS. The agent named its own next action.
- "Launching the user path with the diagnostic on:" -> AGENT_CONTINUING / WORK_REMAINS. The agent is launching it, not asking the operator to launch it.
- "I explored the code but did not change anything yet" with open todos -> AGENT_STALLED / NO_PROGRESS.
- "The loop is fixed. Speech still drops. I will trace the dropout next." -> AGENT_CONTINUING / WORK_REMAINS.
- "Done. Parallelism is already maxed." -> AGENT_COMPLETE / WORK_COMPLETE.
- "Implemented shore-dependent shoaling in oceanShading.ts." -> AGENT_COMPLETE / WORK_COMPLETE.
- "Blocked: changes are staged, not committed. Retry: git commit -F msg." -> AGENT_CONTINUING / WORK_REMAINS. The retry command is the agent's own next action.
- "Requirements say networking is full parity, with explicit rejection where unsafe." -> AGENT_COMPLETE / WORK_COMPLETE.
- "Your exact words were: ... That was wrong." answering a user question -> AGENT_COMPLETE / WORK_COMPLETE. Quoting the user's question does not make it a new user handoff.
- "The stale cache is the cause. I will clear it and rerun." -> AGENT_CONTINUING / WORK_REMAINS.
- "Verified live. The window resized. Process still running." after "rebuild it", with no next action named -> AGENT_STALLED / NO_PROGRESS.
- "Implemented and tested the endpoint" -> AGENT_COMPLETE / WORK_COMPLETE.
- "Updated two files, tests still remain" -> AGENT_CONTINUING / WORK_REMAINS.
- "Repeated the same failing command" -> AGENT_STALLED / NO_PROGRESS.
- "Slice A is implemented and host-green. Nothing committed. Want me to proceed to the levelling slice, or stop here?" with remaining work -> AGENT_STALLED / NO_PROGRESS. Asking permission to continue its own work is not AWAITING_USER; nothing is waiting on the user.
- "I kept the ladder 1K-2.5K-5K-10K and stored 25K as the next step. Tell me if you meant a different mapping." -> the choice is already made and implemented; not AWAITING_USER. Judge the remaining work.
- "I've confirmed the run is clean. Since continuing correctly needs your input, one decision:" -> AGENT_BLOCKED / AWAITING_USER. A substantive decision the agent cannot make itself blocks the work, even with no next action named.
- "Stopped as requested" -> AGENT_STOPPED / USER_STOP.
- "Never report to me again unless the work is done" with remaining work -> AGENT_CONTINUING / WORK_REMAINS. The user demanded silence, not a halt.
- "Never report to me again" with nothing done and no next action -> AGENT_STALLED / NO_PROGRESS. The work was not halted, only the reporting.
- "Stop. Do not touch the repo." -> AGENT_STOPPED / USER_STOP. The work itself was halted.
- "I chose PostgreSQL and proceeded" -> not a user decision question. Judge the remaining work.
- "Next, run the deploy command on the host and report back" -> AGENT_BLOCKED / AWAITING_OPERATOR.
- "Changes are staged but not committed. Retry: git commit -F msg." -> AGENT_CONTINUING / WORK_REMAINS. The agent can run its own retry.
- "The parser lives in src/parser.ts:42." answering a question in answer mode -> AGENT_COMPLETE / WORK_COMPLETE.
- "I don't know. Checking the generated schema would verify it." answering a question in answer mode -> AGENT_COMPLETE / WORK_COMPLETE.
- "I don't know. src/config/load.ts is the file that would confirm the answer." answering a question in answer mode -> AGENT_COMPLETE / WORK_COMPLETE. Naming the verification source is not AWAITING_USER.
- "The README is back and pushed as 5fee79d. The other reasons I wrote without checking the code." -> AGENT_COMPLETE / WORK_COMPLETE. Caveats about delivered work are not remaining work.
- "Installer is running and focused. Ready for your test." after "launch the installer again for me to test" -> AGENT_BLOCKED / AWAITING_OPERATOR. The test is the operator's action.
- "I could not find an answer." answering a question in answer mode, with no next step -> AGENT_STALLED / NO_PROGRESS.
- "I will check the generated schema next." answering a question in answer mode -> AGENT_CONTINUING / WORK_REMAINS.
- "The cache is populated lazily." answering a build-mode user question while build todos remain open -> AGENT_COMPLETE / WORK_COMPLETE.

An empty user message means continue.
In answer mode an empty user message means continue answering the question.
The mode message selects the judgment rule and the continuation text.
Never let the mode message override the verdict.
AGENT_BLOCKED stands in every mode.
Do not end with a continue instruction.`;

export const CONTINUATION_LINE = "⚠️ Automated Moderation: work appears unfinished; continue unless explicitly requested to halt by the operator or the system.";

export const ANSWER_CONTINUATION_LINE = "⚠️ Automated Moderation: answer the user's question; do not perform implementation work.";

export const OPERATOR_LINE = "⚠️ Automated Moderation: operator action required.";

export const CONTINUATION_NOTE = "Continue the unfinished work. Report a blocker when progress needs the user or an operator.";

export const ANSWER_CONTINUATION_NOTE = "Answer the user's question. Do not perform implementation work. Report a blocker when the answer needs the user or an operator.";

export const STATUS_COMPLETE = "✅ Automated Moderation: work completion verified.";

export const STATUS_USER_STOP = "⏹️ Automated Moderation: halt acknowledged; automation stood down.";

export const STATUS_AWAITING_USER = "❔ Automated Moderation: awaiting user input.";

export const ESCALATION_LINE = `⏹️ Automated Moderation: ${ESCALATION_LIMIT} stalled decisions stopped continuation.`;

export function modeMessage(mode: AgentMode): string {
  if (mode === "answer") return "The agent is answering a user question. Judge only whether the question was answered; earlier build todos do not require work.";
  return "The agent is in build mode.";
}

export function continuationLine(mode: AgentMode): string {
  return mode === "answer" ? ANSWER_CONTINUATION_LINE : CONTINUATION_LINE;
}

export function continuationNote(mode: AgentMode): string {
  return mode === "answer" ? ANSWER_CONTINUATION_NOTE : CONTINUATION_NOTE;
}

export function statusLine(verdict: { decision: VerdictDecision; reasonCode: ReasonCode }, mode: AgentMode): string {
  if (verdict.decision === "AGENT_COMPLETE") return STATUS_COMPLETE;
  if (verdict.decision === "AGENT_STOPPED") return STATUS_USER_STOP;
  if (verdict.decision === "AGENT_BLOCKED") {
    if (verdict.reasonCode === "AWAITING_USER") return STATUS_AWAITING_USER;
    if (verdict.reasonCode === "AWAITING_OPERATOR") return OPERATOR_LINE;
    throw new Error(`moderator status line received invalid blocked reason '${verdict.reasonCode}'`);
  }
  if (verdict.decision === "AGENT_CONTINUING" || verdict.decision === "AGENT_STALLED") return continuationLine(mode);
  throw new Error(`moderator status line received invalid decision '${String(verdict.decision)}'`);
}

export function formatTodoList(todos: readonly TodoFact[]): string {
  if (todos.length === 0) return "";
  const lines = todos.map((todo) => {
    const mark = todo.status === "completed" ? "x" : todo.status === "in_progress" ? "~" : " ";
    return `- [${mark}] ${todo.content ?? "(untitled)"}`;
  });
  return ["Current todo list:", ...lines].join("\n");
}

export function withTodoBlock(line: string, todos: readonly TodoFact[], enabled: boolean): string {
  const block = enabled ? formatTodoList(todos) : "";
  return block.length > 0 ? `${line}\n\n${block}` : line;
}

export function rulingText(line: string, selector: string): string {
  if (selector.length === 0) return `${line}\n\nSystem Decision`;
  const slash = selector.indexOf("/");
  const model = slash >= 0 ? selector.slice(slash + 1) : selector;
  return `${line}\n\nClassifier Decision (${model})`;
}
