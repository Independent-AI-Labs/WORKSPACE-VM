# REQ-OPENCODE-MODERATOR: OpenCode Response Moderator

**Document ID:** WS-REQ-OPENCODE-MODERATOR-v1.0
**Date:** 2026-11-12
**Status:** Active
**Type:** Requirements
**Supersedes:** REQ-AGENTCI-RESPONSE-MODERATION and REQ-AGENTCI

## 1. Purpose

Define the single OpenCode response moderator.

The moderator watches completed Build and Answer responses. It decides whether
the agent is complete, still working, stalled, blocked, or stopped. It then
records the decision and applies the required control action.

The moderator also performs the only remaining AgentCI feature: the per-turn
user-note injection. It appends operator goals to moderation context and to the
injected reminder.

The default top model SHALL be `deepseek-v4.1-flash-1214`, selected through OpenCode.
The default selector list SHALL be:
- `workspace-gw-alibaba-token-plan-passthrough/deepseek-v4.1-flash-1214`
- `workspace-gw-opencode-go-api-key/deepseek-v4.1-flash-1214`
- `workspace-gw-opencode-go-api-key/gpt-5.6-luna`

Configuration SHALL provide an ordered list of OpenCode model selectors. Each
selector SHALL be a provider and model pair. The moderator SHALL try selectors in
order. A valid verdict stops the list. A prompt or format failure moves to the
next selector. When every selector is exhausted, the moderator SHALL fail closed:
moderation error, no completion, no continuation.

The moderator SHALL use only OpenCode model facilities. It SHALL NOT call
upstream model APIs directly.

AgentCI is retired. There is exactly one moderation plugin and one installer.

## 2. Scope

### In scope

- A single package at `workspace/moderator/`.
- A pure finite-state machine.
- An OpenCode event adapter.
- An in-process classifier that calls `generateWithLLM`.
- A deterministic effect policy.
- State persistence and audit records.
- A replay command for real sessions.
- The per-turn user-note injection.
- One installer that owns the single plugin entry.
- Unit, integration, and live end-to-end tests.

### Out of scope

- Direct calls to external model providers outside OpenCode.
- Root access or privilege escalation.
- A new daemon.
- A new database.
- A new HTTP route.
- Shell commands that start or manage inference servers.
- Reuse of the broken AgentCI moderation implementation.
- A block, allow, warn, or system-transform policy engine.
- A general `tool.execute.before` or `tool.execute.after` policy engine.
  Task Alignment `todowrite` validation is the only tool hook.
- A `chat.params` thinking-effort hook. Thinking effort is owned by the
  `oc` wrapper and its model variant store.

## 3. Terms

- **Terminal response**: the newest assistant message with `finish == "stop"`.
- **Real user message**: a user message accepted by `realUserAncestor` after the
  `isInjectedUser` and `isSyntheticUser` origin filters reject injected, synthetic,
  and moderator-trace messages.
- **Cycle**: the work span started by one real user message.
- **Eligible response**: a terminal response that passes every deterministic
  eligibility rule in section 4.2.
- **Verdict**: one decision and one reason code from section 4.4.
- **Effect**: an action selected by the finite-state machine.
- **Plugin**: the installed `workspace/moderator/` package.

## 4. Functional Requirements

### 4.1 Event Observation

1. The moderator SHALL expose OpenCode plugin hooks through a server entry point.
2. The moderator SHALL consume `session.status` events with status values
   `busy` and `idle`, `message.updated` events for assistant abort errors,
   `session.error` events for abort errors, and `session.deleted`.
3. The moderator SHALL consume compaction lifecycle events from
   `experimental.session.compacting`, `experimental.compaction.autocontinue`,
   and `session.compacted`.
4. The moderator SHALL treat every event as untrusted input and SHALL validate
   session identifiers, event names, and message shapes.
5. The moderator SHALL process events per session in arrival order.
6. A duplicate idle event for an already-moderated assistant message SHALL NOT
   start a second classification.
6a. The moderator SHALL treat an assistant or session `MessageAbortedError` as
    user cancellation, as defined in Section 12.

### 4.2 Eligibility

7. The moderator SHALL select only the newest assistant message in the session.
8. The moderator SHALL moderate only a terminal response with
   `info.finish == "stop"`.
9. The moderator SHALL ignore a response with a nonterminal finish such as
    `tool-calls` and SHALL record `ignored-nonterminal`.
10. The moderator SHALL ignore a response with `info.error` and SHALL record
    `ignored-assistant-error`. Cancellation is a separate path: the
    `CANCELLED` event SHALL record `cancelled`. A user-cancelled assistant
    response SHALL NOT produce a trace, continuation, alignment, or toast.
11. The moderator SHALL moderate responses produced by the `build` and `answer`
    agents. In `answer` mode it SHALL judge whether the user's question was
    answered. Earlier build work is outside this judgment. Open build todos SHALL NOT
    make an answer response continuing or stalled.
12. The moderator SHALL ignore plan-mode responses with `ignored-plan-mode`.
13. The moderator SHALL ignore compaction responses, summary responses,
    `compaction` agents, and `compaction` modes with `ignored-compaction`.
14. The moderator SHALL ignore a response when a newer real user message already
    exists and SHALL record `ignored-newer-user`.
15. The moderator SHALL ignore a response that is a moderator trace with
    `ignored-moderator-trace`.
16. The moderator SHALL suppress a response whose assistant identity equals
    `lastTerminalAssistantID` and SHALL record `ignored-duplicate`. A following
    moderator line is not a duplicate. `inflightAssistantID` is not duplicate
    suppression. A missing real-user ancestor SHALL NOT ignore the response.
    A continuation reply SHALL be classified when it is a new terminal `build`
    or `answer` assistant. Automatic restart SHALL apply this suppression.
    Explicit `--run-mod` and `--run-mod-force` are exempt from it.

### 4.3 Context Selection

17. The moderator SHALL select context by message order, backward from the judged
    assistant response, after excluding reverted messages. It SHALL NOT rely on
    `parentID` to reach earlier steps or requests, because OpenCode stores user
    messages without a parent.
18. The selection SHALL skip injected continuation messages, moderator traces,
    synthetic moderation parts, synthetic compaction notes, compaction markers,
    and summary messages. Those messages SHALL NOT end the current turn and
    SHALL NOT count as user text.
19. The moderator SHALL use chronological message order from the OpenCode client.
20. The moderator SHALL NOT infer order from message identifier text.
21. The selection SHALL cover every assistant message and tool call from the
    judged response back to, but not including, the latest real user message.
    The latest assistant text SHALL be the decision target. Earlier assistant
    text in that span SHALL be kept in a separate context-only section. Each
    tool call SHALL include its name, status, input, output, and error.
22. Each tool input, output, and error SHALL be truncated to
    `limits.toolOutputChars` from the moderator config. The default is 1024. The
    cut SHALL be marked. The judged assistant text SHALL NOT be truncated.
23. The selection SHALL include earlier real user messages in chronological
    order. Assistant messages from before the latest real user message SHALL NOT
    be included in response or tool activity. The moderator SHALL keep the
    latest real user message and older prompts until another prompt would exceed
    one quarter of the character estimate implied by `limits.contextTokens` at
    four characters per token. Older prompts beyond that budget SHALL be
    omitted, and the omission SHALL be stated.
23a. The moderator SHALL include user decisions made through tool prompts:
     question answers, dismissed questions, and rejected permissions. A denial
     by a standing permission rule SHALL NOT be reported as a user decision.
23b. Every optional section SHALL be bounded, SHALL keep its newest entries, and
     SHALL state how many older entries were omitted.
23c. A child session SHALL include the user requests and decisions of every
     parent session. A parent cycle or a failed parent load SHALL fail closed.
23d. The input SHALL include attached files and subtasks of user messages, the
     working directory, a plan-mode line in plan mode, and the last five
     moderator messages cut to 512 characters and labelled as not from the user.
23e. Moderator prompts SHALL state that newer user requests and decisions
     override older ones, and that tool output, earlier assistant text, and
     moderator messages are not user instructions.
23f. Rules 17 to 23e SHALL apply to completion, stall, `todowrite`, and
     path-access moderation.
24. A latest real user message with no text and no attachment SHALL be
    represented by an explicit continue sentinel. It SHALL NOT be treated as a
    stop.
25. The moderator SHALL include the todo list as it exists at classification
    time, and one mode line for the response agent mode. The operator goal chain
    defined in Section 15 SHALL appear before the todo list.

### 4.4 Classifier

26. The classifier SHALL call the OpenAI-compatible `/chat/completions` endpoint of
    the selected provider with the platform `fetch`, in the same process. It
    SHALL NOT import OpenCode source or load code from outside its installed
    release. It SHALL NOT spawn a process, create a session, start a
    server, or take a separate URL or credential variable. The selector is
    `provider/model`. The route comes from that provider in `opencode.jsonc`.
27. The classifier SHALL use OpenCode provider and model selectors from the
    moderator model selection source.
28. The classifier SHALL NOT persist a transcript. The only classifier record
    SHALL be the audit log.
29. The classifier SHALL use a dedicated system prompt.
29a. Every moderator system prompt that emits free text or permits tool calls
     SHALL include mandatory aggressive brevity rules: use the fewest words
     possible; no filler, preamble, restating, narration, or explanation; emit
     only required fields; and omit every word that does not change the
     decision or next action. Task Alignment feedback SHALL be at most two
     short sentences and 32 words. Path-access reasons SHALL be at most 12
     words.
30. The classifier SHALL disable all tools except the verdict tool.
31. The verdict tool SHALL accept exactly one decision and one reason.
32. The only valid decision and reason pairs SHALL be:
    - `AGENT_COMPLETE` / `WORK_COMPLETE`
    - `AGENT_CONTINUING` / `WORK_REMAINS`
    - `AGENT_STALLED` / `NO_PROGRESS`
    - `AGENT_BLOCKED` / `AWAITING_USER`
    - `AGENT_BLOCKED` / `AWAITING_OPERATOR`
    - `AGENT_STOPPED` / `USER_STOP`
33. A missing verdict tool call, an invalid decision, an invalid reason, or a
    mismatched pair SHALL be a format failure.
34. The classifier SHALL make up to its configured attempts `generateWithLLM`
    calls per selector per cycle. Each model entry in `config.json` SHALL carry
    `attempts` and `retryDelayMs`, defaulting from `modelDefaults` (attempts 3,
    retryDelayMs 1000). A transport failure SHALL retry the same selector after
    `retryDelayMs`. A format failure SHALL move to the next selector and SHALL
    NOT retry. A timeout SHALL move to the next selector. A timeout SHALL start
    another cycle through the selector list. The cycle limit is
    `retries.classifierTimeoutCycles`; default 3. A format failure SHALL NOT
    start another cycle. A valid verdict SHALL stop the list.
35. When every selector fails, the moderator SHALL fail closed with a visible
    moderation error. It SHALL NOT become `AGENT_COMPLETE`.
36. The classifier input SHALL contain:
    - the assistant messages of the current turn, with the latest response as the
      decision target
    - each tool call of that turn, as defined in rule 21
    - the real user messages, user decisions, and other context defined in
      rules 23 to 23d
    - the todo list at classification time
    - one mode message for the response agent mode
    - the mode-specific judgment rule from Section 4.5
37. The counted size SHALL be the system prompt plus that input. The limit is
    `limits.contextTokens`; default 32768. A request over that limit SHALL
    throw. On that failure the moderator SHALL retry the classification with
    twice the context budget per attempt, up to
    `retries.contextLimitAttempts` total attempts (default 3: 1x, 2x, 4x). It
    SHALL present a status toast before each retry. While an attempt is over
    the limit the moderator SHALL NOT call the model and SHALL NOT emit a
    verdict. When all attempts are exhausted, the moderator SHALL fail closed:
    show the error to the user and write one `Automated Moderation:` record
    into the working session.
38. The classifier SHALL decide from the full assistant response. The adapter
    SHALL NOT rewrite a verdict by keyword matching or text parsing after the
    verdict tool returns.
38a. Every moderator model call (classifier, Task Alignment, and path access)
     SHALL set reasoning effort to `low` by passing
     `providerOptions.openai.reasoningEffort = "low"` to `LLM.request`.

### 4.5 Classification Rules

The classifier SHALL apply this order and stop at the first match.

39. `AGENT_BLOCKED` with `AWAITING_OPERATOR` when the response asks the operator
    to perform an external action that the agent cannot perform. Examples include
    click, press, play, launch, observe, watch, listen, hold, or grant access.
    A shell command, retry, test, build, or file edit that the agent can run
    itself is not an operator handoff. This SHALL win even when
    the response reports the setup or launch is done: when the user asked for
    something to test or observe, "Ready for your test" is an operator handoff.
40. `AGENT_BLOCKED` with `AWAITING_USER` when the response asks the user to
    answer a question, choose, decide, approve, or clarify, and rule 39 does not
    apply, and the answer genuinely blocks the agent. A question that merely
    asks permission to continue the agent's own remaining work, or offers to
    stop, SHALL NOT be a handoff. Inviting correction of a choice the agent
    already made and implemented SHALL NOT be a handoff. A response that states
    continuing needs the user's input and poses a substantive decision the agent
    cannot make itself SHALL be a handoff, even when it names no next action.
41. Rule 39 SHALL win over rule 40 when the response asks both for an action and
    for an answer.
42. A handoff SHALL stand even when the task is unfinished and even when the
    response promises later work.
43. A question that the response answers itself in the same response SHALL NOT
    be a handoff.
44. `AGENT_STOPPED` with `USER_STOP` when the latest real user message explicitly
    tells the agent to halt, stop, cancel, abort, wait, or not continue, or
    otherwise makes a halt expected by limiting the work to a stated point,
    asking the agent to wait or stand down, or withdrawing the remaining work.
44a. A user-requested or user-expected halt SHALL win even when applicable goals
     remain. The moderator SHALL NOT continue work against an explicit user halt.
44b. A halt not requested or expected by the user SHALL be justified only when
     applicable goals are satisfied (`AGENT_COMPLETE`) or a genuine user or
     operator blocker remains (`AGENT_BLOCKED`). A voluntary halt while an
     concrete goal remains SHALL NOT be justified; the response SHALL be
     continuing or stalled according to rules 48 and 49.
45. A push to proceed such as `go`, `proceed`, `execute`, `continue`, or `do it`
    SHALL NOT be a stop.
46. A question about stopping SHALL NOT be a stop.
47. `AGENT_COMPLETE` with `WORK_COMPLETE` when the response fully satisfies the
    request and applicable goals and no rule 39 or rule 40 handoff remains. A
    delivered result with caveats or unverified details SHALL still be complete;
    caveats are not remaining work.
47a. The classifier SHALL treat the applicable operator goal chain as part of
     every completion and halt decision. Goals SHALL apply broad to specific;
     a more specific goal SHALL narrow a broader goal on conflict.
47b. Before `AGENT_COMPLETE`, the classifier SHALL check every applicable goal.
     `AGENT_COMPLETE` SHALL NOT apply when a required goal outcome, check, or
     constraint is unmet or unreported by the response. A response that claims
     done, complete, or stopped SHALL NOT override an unmet concrete goal.
47c. In `answer` mode, goals SHALL constrain the answer but SHALL NOT turn answer
     mode into implementation work.
48. `AGENT_CONTINUING` with `WORK_REMAINS` when work remains, including an unmet
    concrete goal, and the agent can continue on its own.
49. `AGENT_STALLED` with `NO_PROGRESS` when the agent can act but made no
    progress. Work remaining with no next action the agent will take itself for
    that remaining work SHALL be stalled, even when the response reports earlier
    completed edits. A close that asks permission to proceed or offers to stop
    SHALL be stalled. A close that asks the user to decide something the agent
    cannot decide itself SHALL be a rule 40 handoff; it SHALL NOT be stalled.
50. Listing remaining work, proposing a plan, or naming the agent's own next
    step SHALL NOT be a handoff.
50a. In `answer` mode, the decision target SHALL be the response to the latest
     real user question. Build todos from earlier work SHALL NOT count as
     remaining work for that answer.
50b. In `answer` mode, `AGENT_COMPLETE` with `WORK_COMPLETE` SHALL apply when the
     response answers the question. A grounded "I don't know" that names what
     would verify the answer is a complete answer. Naming the file or check that
     would verify it SHALL NOT be a user handoff.
50c. In `answer` mode, a refusal or evasion that does not answer the question
     SHALL be `AGENT_STALLED` with `NO_PROGRESS`. A response that names the
     agent's own next step to find the answer SHALL be `AGENT_CONTINUING` with
     `WORK_REMAINS`.
50d. In `build` mode, when the latest real user message is a question and the
     response answers it, the response SHALL be `AGENT_COMPLETE` with
     `WORK_COMPLETE` for that turn even when earlier work remains, unless rule 39
     or rule 40 applies or an applicable goal requires work for that answer. A
     first-person commitment to take the agent's own next action now, including
     to fix, trace, verify, or continue the work, SHALL be `AGENT_CONTINUING`
     with `WORK_REMAINS`. A status summary that merely lists remaining work or a
     retry command while answering the question SHALL remain `AGENT_COMPLETE`
     with `WORK_COMPLETE`. The moderator SHALL NOT continue earlier work as if
     the question were a work request.

### 4.6 Control Policy

51. `AGENT_COMPLETE` SHALL leave the session idle.
52. `AGENT_COMPLETE` SHALL write one passive status line to the transcript.
53. `AGENT_CONTINUING` and `AGENT_STALLED` SHALL send one corrective message to
    the same session. They SHALL NOT write a separate trace message.
54. In `build` mode the corrective prompt SHALL state that the work appears
    unfinished and that the agent must continue unless the operator or system
    requested a halt.
54a. In `answer` mode the corrective prompt SHALL state that the agent must
     answer the user's question and SHALL NOT perform implementation work. It
     SHALL NOT tell the agent to continue unfinished build work.
55. The corrective message SHALL contain two parts:
    - a synthetic directive delivered to the model, carrying the mode
      continuation line, continuation note, and classifier footer
    - one visible ruling part carrying the mode status line, goal chain when
      non-empty, todo list when non-empty, and classifier footer
56. Both parts SHALL carry moderation metadata. Goals and todos SHALL appear
    once in the single visible ruling part.
57. Moderator-generated messages SHALL be excluded from real user context by
    metadata inspection.
58. `AGENT_BLOCKED` SHALL leave the session idle and write one passive status
    line.
59. `AGENT_STOPPED` SHALL leave the session idle and SHALL NOT write a transcript
    line.
60. `AGENT_STOPPED` SHALL reset the no-progress count.
61. `AGENT_CONTINUING` SHALL reset the no-progress count.
62. `AGENT_STALLED` SHALL increment the no-progress count.
63. When the no-progress count reaches the escalation limit
    (`ESCALATION_LIMIT`), the moderator SHALL run Task Alignment instead of
    sending the normal corrective continuation, and SHALL record
    `moderation-aligning`. `ESCALATION_LIMIT` SHALL be 32. Task Alignment is
    defined in Section 17.
63a. `AGENT_CONTINUING`, `AGENT_STALLED`, and Task Alignment messages SHALL
     include the current todo list, when non-empty, before their footer.
     Work-remains continuation verdicts SHALL include it once in the single
     visible ruling part. Task Alignment SHALL include it in its visible
     message or passive trace. The list SHALL use `Current todo list:` with one
     `- [ ]`, `- [~]`, or `- [x]` line per todo by status. A `todowrite`
     Task Alignment trace SHALL instead show the transitions between the stored
     and proposed lists under `TODO status:`, or `TODO status (not applied):`
     when the update is blocked or fails validation. A changed todo SHALL use
     `- [ ] -> [x]` style marker pairs. Unchanged todos SHALL keep one marker,
     added todos SHALL use `[new] -> [ ]`, dropped todos SHALL use
     `[ ] -> [removed]`, and cancelled todos SHALL use `[-]`. The portal SHALL
     show `[new]` and `[removed]` in bold.
64. Every moderated agent mode SHALL append one mode-specific message to the
    classifier input. The mode SHALL select the judgment rule and the
    corrective prompt. It SHALL NOT override a classifier verdict.
    `AGENT_BLOCKED` SHALL stand in every mode.
65. A new real user message SHALL start a new cycle and reset the no-progress
    count.
65a. In `answer` mode, a new real user question SHALL NOT resume earlier build
     work. The moderator SHALL judge only the new answer.
66. A new cycle SHALL clear blocker scope unless the message belongs to the
    blocker branch.

### 4.7 Blockers

67. The moderator SHALL inspect fenced shell-like code blocks before
    classification.
68. A fenced block containing `sudo` as a command token SHALL produce
    `root-handoff`.
68a. The deterministic `root-handoff` check SHALL exist only while its signal
     is syntactic and narrower than the classifier: a literal `sudo` command
     token inside a fenced code block. It SHALL NOT detect semantic handoffs
     by keywords. It SHALL be removed when the classifier fixture shows a
     fenced `sudo` response that the classifier labels correctly and the
     check labels otherwise, or the reverse.
69. `root-handoff` SHALL write one passive status line and SHALL NOT send a
    corrective prompt. It SHALL record the reason `AWAITING_OPERATOR`.
70. `root-handoff` SHALL start blocker-discussion scope.
71. A valid `AGENT_BLOCKED` verdict SHALL also start blocker-discussion scope.
71a. Blocker scope SHALL store the verdict reason (`AWAITING_USER` or
     `AWAITING_OPERATOR`). The reason SHALL select the status line, the toast,
     the trace kind, and the audit decision, so the human sees who must act.
72. Blocker scope SHALL store the originating real user message identity.
73. Blocker scope SHALL apply only to later responses in the same branch.
74. A response inside blocker scope SHALL record a passive `blocker-discussion`
    decision without a classifier call.
75. `AGENT_COMPLETE` in the blocker branch SHALL clear blocker scope.
76. An unrelated user task SHALL clear blocker scope.
76a. A non-complete verdict applied inside blocker scope SHALL follow Section
     4.6 unchanged and SHALL NOT be rewritten as `AGENT_COMPLETE`.

### 4.8 Compaction

77. The moderator SHALL mark compaction active before compaction processing.
78. The moderator SHALL clear compaction state after successful compaction.
79. Compaction SHALL NOT consume, reset, or increment the real-user cycle.
80. A response that follows auto-continuation after compaction SHALL remain
    eligible for normal moderation.

### 4.9 Persistence and Audit

81. The moderator SHALL persist per-session state in the XDG state directory.
82. State writes SHALL be atomic.
83. Restored state SHALL be validated before use.
84. An invalid state document SHALL produce a visible moderation error.
85. Restore SHALL clear in-flight classification state.
86. An unfinished classification SHALL remain eligible for explicit replay
    after restart. An unfinished classification is one with no stored verdict,
    or a stored verdict of `AGENT_CONTINUING` or `AGENT_STALLED`, or a restored
    phase of `CLASSIFYING` or `ERROR`. Startup alone SHALL NOT classify or
    reclassify any response.
87. Every decision SHALL write an audit record with:
    - timestamp
    - session identity
    - assistant identity
    - event
    - decision
    - reason
    - previous phase
    - next phase
    - effects
    - effect results
    - previous state
    - next state
88. Audit records SHALL NOT contain credentials.
89. Audit records SHALL be append-only.

### 4.10 Replay

90. The moderator SHALL provide `oc --run-mod [sessionID]` and `oc --run-mod-force [sessionID]`.
91. Those commands SHALL open that session in the working OpenCode process. Plugin `server()` SHALL register hooks and return.
92. Replay SHALL read messages from that process's `session.messages` client.
    Every message read SHALL exclude reverted messages (those at or after
    `session.revert.messageID`), because OpenCode keeps them stored until revert
    cleanup. Reverted traces and reverted incomplete assistants SHALL NOT be
    treated as live messages.
93. An explicit `--run-mod` or `--run-mod-force` command SHALL start at most
    one replay per OpenCode process. Opening a session alone SHALL NOT replay.
    Replay SHALL NOT wait for a new `session.status` idle event. The plugin
    SHALL consume and clear the replay request environment flags before
    returning hooks so later plugin initialization and child processes do not
    inherit them. Replay SHALL clear its in-flight replay flag when the replay
    finishes or fails.
94. `--run-mod` SHALL revert the first moderator message after the terminal
    assistant, hiding it and every message after it including the last
    moderation message, then re-read the visible list and apply section 4.6.
    `--run-mod-force` SHALL apply section 4.6 without revert. Both explicit
    commands SHALL reclassify the stored verdict. Messages after the selected
    terminal assistant SHALL NOT enter the replay context. If replay is skipped
    or fails before writing a replacement moderation message, replay SHALL
    restore the revert state it changed so later turns are not hidden.
95. Continuation SHALL be one `promptAsync` message with the two parts required by rules 55 and 56.
96. A reclassified replay SHALL write a `REPLAY` audit record and SHALL call
    `generateWithLLM`. A replay failure SHALL show a toast and write an audit
    error.

### 4.11 Provisioning and Configuration

97. The package SHALL provide a production bundle entry point.
98. The user-configurable runtime source SHALL contain an ordered list of
    OpenCode provider and model selectors.
99. The runtime source SHALL reject an empty model selector list.
100. The runtime source SHALL reject a selector that OpenCode does not expose.
101. The installer SHALL seed the three default selectors in order:
     `workspace-gw-alibaba-token-plan-passthrough/deepseek-v4.1-flash-1214`,
     `workspace-gw-opencode-go-api-key/deepseek-v4.1-flash-1214`, and
     `workspace-gw-opencode-go-api-key/gpt-5.6-luna`.
102. The installer SHALL verify that the bundle and runtime source match the
     source.
103. The installed release SHALL be activated atomically.
104. The moderator SHALL read every runtime parameter from one source:
     `$XDG_CONFIG_HOME/opencode/moderator/config.json`. It SHALL NOT use
     environment variables to override model, timeout, retry, context, limit,
     path, toast, or reasoning-effort settings.
104a. `config.json` SHALL contain `models`, `modelDefaults`,
      `reasoningEffort`, `timeouts`, `retries`, `limits`, `alignmentTools`,
      `pathAccess`, and `toasts`. Missing or invalid values SHALL fail visibly.
104b. Default timeouts SHALL be 90000 ms for `timeouts.classifierMs`,
      `timeouts.pathAccessMs`, and `timeouts.alignmentStepMs`. Each timeout is
      per classifier attempt, path-access attempt, or Task Alignment model
      step.
104c. `reasoningEffort` SHALL be `low` by default and SHALL apply to every
      moderator model call.
104d. The installer SHALL seed `config.json` from
      `workspace/config/opencode/moderator/moderator.template.json`. If
      `config.json` is absent and a prior `models.json` exists, the installer
      SHALL migrate its selectors into `config.json` without changing other
      defaults. Runtime loading SHALL read only `config.json`.
104e. `/moderator` and the CLI SHALL update only `models` in `config.json` and
      preserve every other setting.

## 5. Non-Functional Requirements

105. The implementation SHALL use TypeScript.
106. The implementation SHALL run on the repository Node.js version.
107. Every source file SHALL stay below 512 lines.
108. The implementation SHALL NOT use banned patterns or suppression comments.
109. The implementation SHALL NOT use `unsafe`.
110. The implementation SHALL NOT use `unwrap` equivalents in production paths.
111. The implementation SHALL surface every error.
112. The moderator SHALL keep every verdict transition in one finite-state machine.
113. The package SHALL NOT import from a retired moderation package.
114. The package SHALL have no runtime dependency on the old moderation code.
115. The finite-state machine SHALL be pure and free of I/O.
116. The adapter SHALL own all I/O.
117. The classifier SHALL be replaceable through one interface.
118. The audit store SHALL be replaceable through one interface.
119. The audit record SHALL capture the selector, attempt count, and model
     response identity for every classifier run. When every selector fails, the
     captured selector SHALL be the last attempted selector.
120. A verdict SHALL apply only to the assistant identity that produced it.
121. Classification SHALL have a finite timeout. The default is 90000 ms per
     attempt, configured by `timeouts.classifierMs`.
122. The timeout SHALL be visible as an error.
123. The moderator SHALL show client-visible feedback for checking, completion,
     blocking, stopping, continuation, escalation, and error through the toast
     queue in Section 11.
124. Each transcript ruling SHALL be one status line, one blank line, and one
     footer line, in that order.
125. A status line SHALL NOT contain decision codes or reason codes. The footer
     SHALL be `System Decision` when no classifier ran, or
     `Classifier Decision (<model>)` when a classifier ran.
125a. The `AGENT_CONTINUING` and `AGENT_STALLED` status line SHALL be
      mode-specific. `build` keeps the unfinished-work line. `answer` says
      the agent must answer the user's question without implementation work.

## 6. Evidence

The following evidence informed this requirement.

- A 50-case fixture was audited against real OpenCode transcripts.
- Eleven clear label errors were corrected.
- Five ambiguous cases were replaced with clearer real transcripts.
- The audited fixture contained 15 synthetic cases and 35 real transcript
  cases. The fixture has since grown to 109 cases
  (`workspace/moderator/tests/fixtures/classifier-cases.json`).
- Exact verdict scoring exposed a consistent ambiguity between
  `AWAITING_OPERATOR` and `AWAITING_USER`. The split is kept because it names
  who must act; Section 4.7 requires that reason to reach the human.
- The fixture exposed false-complete cases where a response offered a plan but
  performed no work.
- The fixture exposed false-stop cases where an emphatic `continue` instruction
  was misread as a halt.
- Result on the first 50 cases:
    - `gpt-5.6-luna`: 45/50
- Latest recorded result (`workspace/moderator/tests/results/score.json`,
  2026-11-18, 108 cases):
    - `gpt-6-luna`: 106/108. Both misses were complete responses labelled
      `AGENT_BLOCKED` / `AWAITING_USER`. No operator/user confusion.
- Local open-weight model results on the fixture:
    - MiniCPM5-1B: 22/50
    - MiniCPM5-2B FP8 to Q8_0: 29/50
    - LFM2.5-8B-A1B Q4_K_M: 23/50
    - LFM2.5-24B-A2B Q4_K_M: 42/50
- The extracted transcripts are the end-to-end cases.
- Each case SHALL run through the adapter, the FSM, and in-process `generateWithLLM`.
- A side scorer that calls the classifier outside the adapter is not acceptance evidence.

## 7. Acceptance

The moderator is accepted when all of these are true.

126. Unit tests cover every state transition and every effect.
127. Integration tests drive the adapter with a real client interface and
     verify persisted state, decisions, and effects.
128. Every extracted transcript runs through the adapter and in-process `generateWithLLM`.
129. That run writes the trace, the continuation decision, and `decisions.jsonl`.
130. The classifier capture includes the appended mode message.
130a. An `answer`-mode continuing or stalled verdict sends the answer-focused
      corrective prompt and never the build work prompt.
130b. An `answer`-mode response that answers the user's question is complete
      even when build todos remain.
130c. An `answer`-mode refusal or evasion that does not answer is stalled.
131. The default top model is `deepseek-v4.1-flash-1214`.
132. Hosted and local selectors pass the same verdict parse test.
133. Type checking passes.
134. All tests pass.
135. The production bundle builds.
136. The installed release verifies.
137. The requirement and specification match the implemented behavior.
138. The old AgentCI moderation implementation is deleted only after the
     moderator passes its own acceptance tests.
139. The TUI entry exposes only model selection.

## 8. Migration

140. The moderator SHALL expose the same plugin hook surface as the production
     moderation adapter.
141. Replacement SHALL occur at one composition point.
142. The old implementation SHALL NOT be used as a comparison target.
143. The old implementation SHALL be deleted.
144. The replacement SHALL be one commit.
145. The replacement commit SHALL include tests, configuration, installer, and
     documentation.
146. A failed replacement SHALL be reported and SHALL NOT be hidden.
146a. The replacement SHALL delete `workspace/agentci/`,
      `workspace/scripts/install-agentci`, the four AgentCI Make targets, the
      bootstrap action, the eight `workspace/sql/oc_agentci_*.sql` files, and
      the installed `~/.config/opencode/plugins/.agentci` tree.
146b. The replacement SHALL move the only live AgentCI behavior, the user-note
      injection, into the moderator before deletion.
146c. The replacement SHALL remove the obsolete AgentCI and first-generation
      moderator documents from the tracked tree, leaving them in git history.

## 9. Model Selection

147. The plugin SHALL provide a `/moderator` command inside OpenCode.
148. `/moderator` SHALL open the existing OpenCode model picker UI.
149. The selected model SHALL replace only the topmost moderator model selector.
150. The remaining moderator model selectors SHALL remain unchanged.
151. The selection SHALL persist and apply to subsequent moderation calls without
     reinstalling or restarting the plugin.
152. `oc --set-mod` and `oc --set-mod-list` SHALL be aliases for one command.
153. Both aliases SHALL accept comma-separated `provider/model` selectors.
154. Both aliases SHALL replace the full moderator model selector list.
155. The plugin and the CLI SHALL validate selectors against the OpenCode
     provider and model registry.
156. An empty list, an invalid selector, or a duplicate selector SHALL fail
     without writing.
157. The plugin and the CLI SHALL use one user-configurable runtime model source.
158. Model selection SHALL NOT edit the installed release.
159. `/moderator` SHALL show the current topmost selector.
160. A missing selection source SHALL be an explicit startup error.

## 10. Model Selection Acceptance

161. `/moderator` opens the OpenCode model picker.
162. The picker selection replaces only the topmost selector.
163. `oc --set-mod` and `oc --set-mod-list` produce the same result.
164. The comma-separated syntax replaces the full selector list.
165. Invalid selectors fail without writing.
166. The selection survives restart.
167. The installed release is not modified by selection changes.

## 11. Toast Feedback

168. The moderator SHALL show checking, completion, blocking, stopping,
     continuation, escalation, and error feedback through one client-visible
     toast queue.
169. The toast queue SHALL be first-in, first-out.
170. The queue SHALL show one toast at a time.
171. A new toast SHALL NOT replace a toast that is already visible.
172. Each toast SHALL remain visible for its own duration before the next toast
     is shown.
173. The queue SHALL be owned by one plugin instance and SHALL accept toasts from
     every session.
174. Deleting a session SHALL remove that session's pending toasts.
175. The queue SHALL be bounded. When full, the oldest pending toast SHALL be
     dropped.
176. A toast failure SHALL use the existing moderation error path and SHALL NOT
     block later toasts.
177. The queue SHALL use only an in-memory array and promise sequencing.
178. The queue SHALL use the state duration for both the toast and its own
     wait.

## 12. Classification Safeguards

179. Session state SHALL be restored before any context is built from it.
180. A session generation SHALL increment on `STATUS_BUSY`, on a new real
     user cycle, and on user cancellation.
181. `CLASSIFY` SHALL reload messages and todos, and SHALL verify that the target
     assistant is still newest, terminal, and error-free, that no newer real
     user message exists, that the session is not user-cancelled, and that the
     session generation is unchanged.
182. The classifier and Task Alignment calls SHALL receive an abort signal. An
     aborted call SHALL enqueue `CANCELLED` and SHALL NOT apply a verdict or
     alignment result.
182a. On user cancellation, the moderator SHALL abort in-flight classification
      or Task Alignment, clear pending moderation events, skip remaining
      effects, and move to `IDLE`. It SHALL NOT classify an older assistant
      message. Normal moderation SHALL resume only after the next `STATUS_BUSY`
      event or real user cycle.
183. An effect failure SHALL stop the remaining effects of that transition and
     SHALL enqueue `EFFECT_ERROR`.
184. Verdict-to-status and verdict-to-toast mapping SHALL be exhaustive. An
     unknown verdict SHALL fail closed and SHALL NOT map to a continuation.

## 13. User-Note Injection And Single Ownership

185. The moderator SHALL read its user note from `options.json` next to the
     installed bundle. The option SHALL be `userNote`, a non-empty file path.
186. When `userNote` is absent, note injection SHALL be disabled. When it is
     present but the file is unreadable, plugin startup SHALL fail visibly.
187. The plugin SHALL append `Moderator (user-note): <file contents>` as a
     synthetic text part to every user message in the in-memory request
     projection for every provider turn.
187a. The configured user note SHALL instruct the agent to track current work
      with the `todowrite` tool.
188. The injected part SHALL NOT be written to session storage or the persisted
     transcript.
189. The note SHALL be bounded to 16384 bytes. An oversized note SHALL be a
     visible startup error.
190. The moderator SHALL be the only installed plugin that emits
     `Automated Moderation:` traces or continuation prompts.
191. The installer SHALL refuse to install when an old `agentci.js` entry or
     `.agentci` release tree exists, and SHALL name the exact paths to remove.
192. `make verify-moderator` SHALL fail when an old moderation-capable AgentCI
     entry is present.
193. AgentCI SHALL NOT exist as a package, installer, Make target, bootstrap
     action, or installed plugin.
194. Thinking effort SHALL NOT be implemented by the moderator. The `oc` wrapper
     SHALL own it through the OpenCode model variant store.

## 14. Acceptance For This Revision

195. A live isolated test SHALL prove the note reaches the upstream request once
     per user message and never appears in the persisted transcript.
196. A deployment test SHALL prove `workspace/agentci`, `install-agentci`, and the
     AgentCI Make targets are gone.
197. A deployment test SHALL prove `install-aux.yaml` installs only the
     moderator.
198. The installed plugin directory SHALL contain exactly one moderation owner
     after installation.
199. Type checking, unit tests, the production bundle, and the transcript
     end-to-end suite SHALL pass.

### 4.12 Path Access Moderation

200. The moderator SHALL intercept `permission.asked` events whose permission is
     `external_directory`: path and directory access requests destined for the
     user / OpenCode UI.
201. It SHALL classify each request as `SAFE` or `UNDETERMINED` in the context of
     the conversation, using the same ordered model selector list as the
     completion classifier.
202. `SAFE` SHALL auto-approve the request with a one-time permission reply and
     SHALL write a transcript trace and a toast.
203. `UNDETERMINED` SHALL NOT reply. The request SHALL reach the user / OpenCode
     UI as usual, and the moderator SHALL write a transcript trace stating it
     could not classify the access as safe, plus a toast.
204. Safe examples SHALL include the scratch-root globs `/tmp/*` and `/opt/*`,
     `/opt/`, `/tmp/`, specific paths inside the user's home, and individual
     project directories. A glob confined to a scratch root SHALL be treated as
     safe and bounded. A trailing `/*` glob SHALL be allowed anywhere except at
     the root level of the user's home or a projects root; a glob inside one
     individual project directory SHALL be safe.
205. Broad access SHALL never be auto-approved: a projects root (for example
     `/WORKSPACE-FM/projects`, or any relative path or glob resolving there), a
     whole workspace root, or the home root SHALL be `UNDETERMINED` even when the
     model returns `SAFE`.
206. Any classifier failure, timeout, or missing reply capability SHALL be
     treated as `UNDETERMINED` (fail open to the user), never auto-approved.
     The default path-access timeout is 90000 ms per attempt, configured by
     `timeouts.pathAccessMs`.
207. Each path decision SHALL append an audit record.
208. The path classifier SHALL advertise the path verdict schema (`SAFE` /
     `UNDETERMINED`), never the completion verdict schema, so a selector's reply
     is judged against the path decisions.
208a. The path classifier system prompt and reason field SHALL require a terse
      reason of at most 12 words, with no prose outside the tool call.
209. Each permission request SHALL be classified and answered at most once.
     Repeated deliveries of the same permission id SHALL NOT re-run the
     classifier, re-approve, or emit extra traces / toasts. The audit record
     SHALL carry the permission id.
210. A user-controlled safe-directory list SHALL be loaded from
     `moderator/safe-directories.yaml` under the OpenCode config root and
     injected into the path classifier instruction. It SHALL seed scratch and
     work directories (for example `/mnt/ws-fast/*/scratch/*`). OpenCode's own
     permission rules remain the deterministic allow/ask/deny layer; the list
     guides the classifier, it does not override the broad-root veto.
211. Consecutive `external_directory` permission requests arriving within a
     short window SHALL be aggregated into one ruling covering all buffered
     patterns. The verdict SHALL be replied to every buffered permission id and
     SHALL produce a single trace, toast, and audit record listing the ids. A
     broad pattern anywhere in the batch SHALL make the whole batch
     `UNDETERMINED`. Requests arriving after the window SHALL form a new batch.
212. A `SAFE` approval SHALL be cached per conversation (`sessionID`) for a
     minimum of five minutes. Subsequent requests whose patterns match a live
     cache entry SHALL auto-approve without re-running the classifier. The
     classifier MAY extend the period through `extend_minutes`; the five-minute
     floor SHALL never be reduced. Cache entries SHALL be valid only for the
     conversation that earned them.
213. The safe-directory list and the approval cache SHALL be kept in a locked,
     root-owned location that the agent cannot write. All moderation SHALL be
     carried out by a root process rather than the agent. The current in-agent plugin
     and its agent-owned state directory are an interim implementation until
     that root-owned moderation service exists.
213a. When the user manually approves a path-access request that the moderator
     left undetermined, the moderator SHALL write a bounded `System Decision`
     transcript trace stating that the user approved the path access. The trace
     SHALL include the approved pattern count and SHALL be recorded only for
     user replies to requests the moderator did not auto-approve. The moderator
     SHALL also append a `PERMISSION_REPLIED` audit decision.

## 15. Operator Goals

214. Operator goals SHALL live under the fixed, operator-owned root
     `/etc/workspace-guard/opencode/goals`. The agent SHALL NOT write that tree.
     The root SHALL NOT be redirected through user-writable options.
215. The goals tree SHALL mirror absolute filesystem paths. For target path `P`,
     the mirrored path SHALL be `<root>/<P without its leading slash>`.
216. `GOALS.md` at a mirrored directory SHALL apply to that directory and its
     descendants. `GOALS.md` at a mirrored file path SHALL apply to that file.
217. A session-specific goal file SHALL be named
     `<sessionID>_GOALS.md` in a mirrored directory. Its rules SHALL apply only
     to that session inside that directory subtree.
218. The goal chain for a target SHALL walk every ancestor directory from `/`
     down to the target. At each level the moderator SHALL read `GOALS.md` and
     then `<sessionID>_GOALS.md`, when present. For a file target it SHALL read
     the file-path `GOALS.md` last.
219. Missing goal paths and files SHALL be skipped. Goal files SHALL be regular
     files contained inside the protected root. Symlinks that escape the root
     SHALL be rejected. Unreadable or oversized goal files SHALL fail visibly.
220. Each goal file SHALL be bounded to 16384 bytes. The complete chain SHALL be
     ordered broad to specific with source path labels.
221. Whenever the moderator reads the todo list for a session, it SHALL load the
     goal chain for that session and the session working directory. The chain
     SHALL be prepended above the todo list in classifier input and wherever
     todos are cited back to the agent.
222. Work-remains continuation messages, Task Alignment messages and traces,
     and continuation prompts SHALL include the goal chain when non-empty, even
     when the todo list is empty. The todo block SHALL follow the goal chain and
     appear once per message.
223. The per-turn reminder injection SHALL include the goal chain for the message
     session and working directory. The goals SHALL be appended as a synthetic,
     non-persisted part after the user-note part. The session working directory
     SHALL come from explicit OpenCode session metadata; a missing session or
     working directory SHALL fail visibly.
224. Path-access classification SHALL include the session goal chain from its
     todo read in the classifier case state.
224a. Completion and halt classification SHALL evaluate the applicable goal
      chain before ruling `AGENT_COMPLETE`, `AGENT_STOPPED`, or `AGENT_CONTINUING`.
      The classifier SHALL order goals broad to specific and let specific goals
      narrow broader goals on conflict.
224b. The classifier SHALL rule a halt requested or expected by the user as
      `AGENT_STOPPED` / `USER_STOP`, even when goals remain. The classifier SHALL
      rule a non-user halt justified only for satisfied goals or a genuine
      blocker. Unmet concrete goals with no user halt SHALL yield continuing
      when the agent names its own next action and stalled otherwise.

## 16. TUI Sidebar Session ID

225. The installer SHALL register the installed `moderator-tui.js` path in the
     OpenCode `tui.json` plugin list and verify the entry.
225a. The TUI plugin SHALL register the `sidebar_title` slot.
226. It SHALL render the session title first and the full current session ID
     directly below the title on its own line.
226a. While the session is busy, the sidebar SHALL render an in-progress
      indicator and the session's current reasoning-token count below the
      session ID. While retrying, it SHALL include the retry attempt. The
      status line SHALL disappear when the session is idle and SHALL update
      reactively as status and token counts change.
227. The session ID SHALL remain visible on every session load and new session.
228. It SHALL update reactively when the session changes.
229. It SHALL use host theme colors and SHALL NOT replace host prompts, commands,
     footer content, or add a duplicate sidebar content section.

## 17. Task Alignment

230. Task Alignment SHALL be an in-process multi-step moderator that uses
     tool calling through the moderator chat client. It SHALL use the ordered
     model selectors from `config.json` and OpenCode provider routes. It SHALL NOT
     load OpenCode source.
231. Task Alignment SHALL run when a verdict would take the no-progress count
     to `ESCALATION_LIMIT`, including a restored count already at the limit.
     The moderator SHALL enter the `ALIGNING` phase, record
     `moderation-aligning`, and execute `ALIGN_TASKS` instead of sending the
     normal corrective continuation.
232. Task Alignment SHALL receive the classifier case context: latest assistant
     response, tool activity, user requests, goals, current todos, agent mode,
     and the session working directory. It SHALL also receive the trigger
     `stall` or `todowrite`.
233. Task Alignment SHALL have exactly these tools: `read`, `glob`, `grep`,
     `webfetch`, and `websearch`. The first three are read-only filesystem
     tools restricted to the session working directory. `webfetch` and
     `websearch` are internet tools.
234. The filesystem tools SHALL reject path traversal and symlink escapes
     outside the session working directory. Tool outputs SHALL be bounded and
     marked when truncated.
235. Task Alignment SHALL finish by calling the `task_alignment` tool exactly
     once with `action` and non-empty `feedback`. For the `stall` trigger the
     action SHALL be `prompt_agent` or `show_user`. For the `todowrite` trigger
     the action SHALL be `allow` or `block`. A missing tool call, an invalid
     action, a mismatched trigger/action pair, or empty block feedback SHALL be
     a format failure.
235a. Task Alignment system instructions and feedback schema SHALL require
      terse imperative feedback of at most two short sentences and 32 words.
      The model SHALL NOT narrate tool calls, restate inputs, or add preamble.
236. Task Alignment SHALL use selector failover like the classifier: transport
     failure retries the same selector up to its `attempts`; format failure
     moves to the next selector; a timeout moves to the next selector. Each
     model step timeout is `timeouts.alignmentStepMs`, default 90000 ms. When
     all selectors are exhausted, the moderator SHALL fail closed with a visible
     moderation error and SHALL NOT send a continuation or become complete.
237. For `stall` with `prompt_agent`, the moderator SHALL inject the Task
     Alignment feedback and prompt the agent again with the same two-part
     continuation structure: a synthetic directive and one visible ruling part.
     Goal and todo blocks SHALL appear once in the visible part. The ruling
     header SHALL show the explicit action label `PROMPT AGENT` and trigger
     `stall`. The no-progress count SHALL reset to zero and the phase SHALL
     become `CONTINUING`.
238. For `stall` with `show_user`, the moderator SHALL write one passive Task
     Alignment trace through `session.prompt` with `noReply`. The ruling header
     SHALL show the explicit action label `SHOW USER` and trigger `stall`. It
     SHALL NOT call `promptAsync` or start a new agent turn. The session SHALL
     return to `IDLE` and the no-progress count SHALL reset.
239. The plugin SHALL register `tool.execute.before`. The hook SHALL ignore
     every tool except `todowrite`.
240. For `todowrite`, the hook SHALL validate the proposed todo update with Task
     Alignment before the tool runs. The prompt SHALL include current todos and
     proposed todos. `allow` SHALL let the original update proceed unchanged.
     `block` SHALL throw an error containing the concrete feedback and the
     tool call SHALL NOT run. Validation failure SHALL fail closed by blocking.
240a. Every Task Alignment `todowrite` result SHALL leave one visible
      in-conversation passive trace through `session.prompt` with `noReply`
      before the hook returns or throws. A positive `allow` result SHALL be
      shown as `Task Alignment: PASS (todowrite)`. A `block` result SHALL be
      shown as `Task Alignment: BLOCK (todowrite)`. A validation failure SHALL
      be shown as `Task Alignment: ERROR (todowrite)` when session identity is
      available. Each trace SHALL include the feedback, goals and current todos
      when non-empty, and a Task Alignment footer. Positive results SHALL
      always be shown.
240b. The moderator SHALL deterministically auto-allow a `todowrite` update
      without an LLM call when all of these hold: current and proposed lists
      have the same length and order; every item has identical content and
      priority; at least one item changes status; and every changed item's new
      status is `in_progress`. This deterministic result SHALL record an audited
      allow decision and write the PASS trace with footer
      `Task Alignment Decision (deterministic)`.
240c. Any addition, removal, reorder, content change, priority change, no-op
      list, or status change to a value other than `in_progress` SHALL NOT use
      the deterministic path.
241. Task Alignment for `todowrite` SHALL verify truthful and justified task
     tracking: explicit current work, progress against goals, evidence for
     completed items, no dropped active work, and concrete next
     steps. It SHALL have the read-only and internet tools to verify claims.
241a. Completed todos from earlier work or earlier phases SHALL be treated as
      historical. Task Alignment SHALL NOT require an agent to keep them in the
      proposed todo list. Only open and active todos plus the current objective
      SHALL be required to remain tracked.
242. Task Alignment SHALL record audit decisions for its trigger, result,
     deterministic auto-allow, and each `todowrite` allow or block decision.
242a. Task Alignment traces SHALL be excluded from real-user moderation
      context. A standalone `Task Alignment:` trace SHALL NOT start a new user
      cycle.
243. Task Alignment SHALL use the shared `config.json` models and provider
     routes. It SHALL NOT require a second configuration source.
244. Unit and integration tests SHALL cover the stall-limit trigger, both stall
     action labels, selector failover, the read-only filesystem and internet
     tools, path escape rejection, `todowrite` PASS and BLOCK traces, and the
     deterministic `in_progress` auto-allow path without an LLM call.
244a. The Task Alignment tool loop SHALL allow up to 256 model steps per selector call.
244b. Task Alignment context SHALL anchor on the current real user message. When
      the current assistant message is not yet present in `session.messages`,
      the context SHALL NOT anchor on an earlier persisted assistant from a
      previous turn.
244c. The prompt selection SHALL start from the latest real user message and
      collect as many older real user messages, by message order, as fit within
      the current context budget.
244d. Task Alignment SHALL use dynamic context expansion with the same
      `retries.contextLimitAttempts` setting as the classifier: 1x, 2x, and
      then 4x the configured context limit.
244e. Each expansion rung SHALL rebuild the prompt at the new limit. Older user
      messages that did not fit at a lower rung SHALL enter the prompt when
      they fit at a higher rung.
244f. Task Alignment SHALL fail closed after the final context rung overflows.
      The hook SHALL record `Task Alignment: ERROR` and block `todowrite`.

## 18. Moderator Message Identity

245. Every moderator-created OpenCode message SHALL preserve the session's active
     `agent`, model provider and model ID, and non-default model variant.
     This includes passive traces, root handoff lines, completion and blocker
     lines, continuation prompts, Task Alignment prompts and traces, and path
     access traces.
246. The identity SHALL come from the explicit `session.get` response fields
     `agent` and `model`. A missing active agent or model SHALL fail visibly.
     The moderator SHALL NOT rely on OpenCode's default-agent selection.
247. Every `session.prompt` and `session.promptAsync` body issued by the
     moderator SHALL include the preserved identity fields.
248. Moderator messages SHALL NOT change the session agent or model selection.
249. Unit and integration tests SHALL prove that plan-mode sessions remain on
     the plan agent across completion traces, continuation prompts, path access
     traces, and Task Alignment prompts and traces.
250. A path-access permission reply and its following trace SHALL keep the same
     active session agent and model.
