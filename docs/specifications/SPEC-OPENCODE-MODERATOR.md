# Specification: OpenCode Response Moderator

**Document ID:** WS-SPEC-OPENCODE-MODERATOR-v1.0
**Status:** Active
**Date:** 2026-11-12
**Requirement:** `docs/requirements/REQ-OPENCODE-MODERATOR.md`
**Supersedes:** SPEC-AGENTCI-RESPONSE-MODERATION, SPEC-OPENCODE-RESPONSE-MODERATOR,
and SPEC-AGENTCI

## 1. Purpose

This specification defines the single OpenCode response moderator.

The package lives at `workspace/moderator/`. It owns completion moderation and
the per-turn user-note injection. AgentCI is retired.

The package SHALL implement this specification. Refinements discovered during
implementation SHALL update both documents.

## 2. Package Layout

```text
workspace/moderator/
  package.json
  tsconfig.json
  benchmarks/
  src/
    types.ts          shared state, event, effect, verdict types
    fsm.ts            pure reducer
    context.ts        message selection and classifier input
    classifier.ts     in-process LLM.generate caller
    prompt.ts         classifier system prompt
    config.ts         runtime model configuration
    model-select.ts   shared model selector persistence
    audit.ts          state and audit persistence
    adapter.ts        event wiring, effect execution, and replay
    toast-queue.ts    serialized in-memory toast queue
    user-note.ts      per-turn user-note injection
    cli.ts            replay command entry point
    server.ts         OpenCode server plugin entry point
    tui.ts            OpenCode TUI plugin entry point
  tests/
    fixtures/classifier-cases.json
    fixtures/regressions/
    user-note.test.ts
    fsm.test.ts
    context.test.ts
    classifier.test.ts
    adapter.integration.test.ts
    toast-queue.test.ts
    messages-inject.live.ts
```

Configuration lives under `workspace/config/opencode/moderator/`:

- `models.template.json`
- `user-note.md`

`package.json` exports `./server`, `./tui`, and `./cli`.

No file in `src/` may import from a retired package.

## 3. Interfaces

### 3.1 Plugin Entry Point

`src/server.ts` exports one default object.

```text
id: "moderator-server"
server(input, options) -> OpenCode hooks
```

The returned hooks contain:

- `event`
- `experimental.chat.messages.transform`
- `experimental.session.compacting`
- `experimental.compaction.autocontinue`

### 3.2 OpenCode Client

The adapter consumes the client supplied by the plugin host.

Required methods:

- `session.messages`
- `session.todo`
- `session.prompt`
- `session.promptAsync`
- `session.revert`
- `session.list`
- `tui.showToast`

The adapter defines local TypeScript interfaces for these methods. It does not
import production moderation types.

### 3.3 Classifier Port

The classifier port has one operation.

```text
classify(models, input) -> ClassifierOutcome
```

`ClassifierOutcome` contains:

- `verdict` or `undefined`
- `error` or `undefined`
- `capture` with selector, attempts, and duration

The classifier port imports `LLM.generate` and calls it in-process.

It does not spawn a process.

It does not create a session.

It does not start a server.

It does not write to an OpenCode database.

### 3.4 TUI Entry Point

`src/tui.ts` exports one TUI plugin with id `moderator-tui`.

The TUI plugin registers the `/moderator` command.

The command opens the OpenCode model picker and writes the chosen selector to the
shared model selection source.

### 3.5 Model Selection Port

The model selection port has three operations.

```text
readModels() -> ModelSelector[]
writeModels(models) -> void
replaceTopModel(selector) -> void
```

The port validates selectors through the OpenCode provider and model registry.

### 3.6 Audit Port

The audit port has three operations.

```text
readState(sessionID) -> unknown | null
writeState(sessionID, state) -> void
appendRecord(sessionID, record) -> void
```

## 4. Runtime Configuration

The installer default is written to the user-configurable runtime source.

```json
{
  "models": [
    {
      "providerID": "workspace-gw-alibaba-token-plan-passthrough",
      "modelID": "deepseek-v4.1-flash-1017"
    },
    {
      "providerID": "workspace-gw-opencode-go-api-key",
      "modelID": "deepseek-v4.1-flash"
    },
    {
      "providerID": "workspace-gw-opencode-go-api-key",
      "modelID": "gpt-5.6-luna"
    }
  ]
}
```

The runtime reads only:

```text
$XDG_CONFIG_HOME/opencode/moderator/models.json
```

The installer seeds that file from `models.template.json` when absent.

Rules:

- `models` MUST be a non-empty ordered array.
- Each entry MUST have a non-empty `providerID`.
- Each entry MUST have a non-empty `modelID`.
- Each entry MAY carry `attempts`, an integer >= 1. Default 3.
- Each entry MAY carry `retryDelayMs`, an integer >= 0. Default 1000.
- The first entry is the top moderator model.
- The default top selector MUST resolve to `deepseek-v4.1-flash-1017`.
- Every selector MUST exist in the OpenCode provider and model registry.
- The installer validates selectors against the rendered configuration.
- The runtime validates selectors against the live registry at startup.
- The runtime MUST NOT call provider APIs directly.
- The runtime MUST NOT read provider credentials.
- Missing runtime source is an explicit startup error.
- Invalid runtime source is an explicit startup error.
- Startup validates each selector through `client.provider.list()`.
- The CLI validates each selector against the OpenCode config provider blocks.
- The CLI accepts `opencode.json` and `opencode.jsonc`.
- The CLI strips comments and trailing commas before parsing.

The plugin reads this file at startup and reloads it when it changes.

`/moderator` replaces only the first entry and updates the in-memory list.

`oc --set-mod` and `oc --set-mod-list` replace the full list.

The installed release is never edited.

### 4.1 Installer

The installer MUST:

- Build the bundle from source with `npm run build`.
- Install dependencies with `npm ci`.
- Seed `models.json` from `models.template.json`.
- Render `options.json` next to the bundle with the absolute `userNote` path.
- Create a versioned release directory.
- Verify bundle, TUI, options, and user-note presence.
- Verify each selector against the rendered OpenCode provider and model
  configuration.
- Register both the server and TUI plugin entries.
- Activate the release through an atomic symlink change.
- Compare the installed bundle, TUI, options, and runtime source with the source
  on verify.
- Refuse to replace non-moderator plugin entries.
- Refuse to install when an old `agentci.js` entry or `.agentci` tree exists.

A failed build, failed model check, failed note check, or failed verification
MUST fail the install.

### 4.2 Model Selection Command

The TUI plugin registers `/moderator` through `api.command.register`.

The command opens `api.ui.DialogSelect`.

The options come from `api.state.provider`.

The chosen selector replaces only the first entry in
`$XDG_CONFIG_HOME/opencode/moderator/models.json`.

The remaining entries stay in order.

The write is atomic.

The in-memory selector list is updated before the next moderation call.

A toast confirms the new top selector.

### 4.3 CLI Model Selection

The CLI supports:

```text
oc --set-mod <provider>/<model>[,<provider>/<model>...]
oc --set-mod-list <provider>/<model>[,<provider>/<model>...]
```

The two flags are aliases.

Both replace the full selector list.

Both validate every selector before writing.

Empty input, an invalid selector, or a duplicate selector fails without writing.

A successful write prints the new list.

## 5. State Model

State is durable per session.

```text
phase                    IDLE | OBSERVING | CLASSIFYING | CONTINUING | ERROR
inflightAssistantID      assistant under moderation
lastTerminalAssistantID  last moderated terminal assistant
realUserCycleID          current real user message identity
consecutiveNoProgressCount
blocker                  null | { source, originUserID }
compactionActive         boolean
pendingContext           null | ContextFact
```

`ContextFact` contains:

```text
assistantID
userMessageID
agentMode
todosOpen
```

Rules:

- The state contains no client objects, promises, or message objects.
- State is validated before every transition.
- Invalid state produces `moderation-error`.
- Restore clears `inflightAssistantID` and `pendingContext`.
- Restore sets `phase` to `IDLE`.
- Restore clears `compactionActive`.
- An unfinished classification is one with no stored verdict, a stored
  `AGENT_CONTINUING` or `AGENT_STALLED` verdict, or a restored `CLASSIFYING`
  or `ERROR` phase.
- Restore keeps `lastTerminalAssistantID` unless it belongs to an unfinished
  classification.
- An unfinished classification remains eligible for explicit replay.
- Startup alone does not classify or reclassify any response.
- Duplicate suppression uses `lastTerminalAssistantID` only. Explicit
  `--run-mod` and `--run-mod-force` are exempt.
- `inflightAssistantID` marks an in-flight classification, distinct from a duplicate.
- A verdict applies only to the assistant identity that produced it.
- The `VERDICT` event carries the response `agentMode`. The FSM uses it to
  select the mode judgment rule and the mode continuation text.

## 6. Events

| Event | Accepted phases | Meaning |
|---|---|---|
| `STATUS_BUSY` | all | session started work |
| `TURN_ENDED` | `OBSERVING` | terminal assistant facts are available |
| `CONTEXT_LOADED` | `OBSERVING` | context load completed |
| `VERDICT` | `CLASSIFYING` | classifier returned a verdict and the response agent mode |
| `CANCELLED` | `CLASSIFYING`, `CONTINUING` | user superseded the work |
| `CONTINUATION_PERSISTED` | `CONTINUING` | corrective prompt is durable |
| `NEW_USER_CYCLE` | all | real user started a new cycle |
| `COMPACTION_STARTED` | all | compaction began |
| `COMPACTION_COMPLETED` | all | compaction finished |
| `TRACE_PERSISTED` | all | transcript status is durable |
| `EFFECT_ERROR` | all | an effect failed |
| `REPLAY` | `IDLE`, `ERROR` | explicit replay classifies without a busy event |

Events outside their accepted phase produce `ignored-outside-phase`.
The phase does not change. The audit `reason` is `outside-phase`.

`NEW_USER_CYCLE` writes `new-user-cycle`.
`CANCELLED` writes `cancelled`.

Eligibility is checked on `CONTEXT_LOADED` and `REPLAY`.
One flag, one decision, no toast, no classifier call.
First match wins:

| Flag | Decision | Audit reason |
|---|---|---|
| not terminal | `ignored-nonterminal` | `nonterminal` |
| assistant error | `ignored-assistant-error` | `assistant-error` |
| plan mode | `ignored-plan-mode` | `plan-mode` |
| compaction | `ignored-compaction` | `compaction` |
| newer real user | `ignored-newer-user` | `newer-user` |
| moderator trace | `ignored-moderator-trace` | `moderator-trace` |
| same `lastTerminalAssistantID` | `ignored-duplicate` | `duplicate` |

A null real-user ancestor does not match a row.
A continuation reply is a normal next turn.

## 7. Effects

| Effect | Executor |
|---|---|
| `LOAD_CONTEXT` | read messages and todos |
| `CLASSIFY` | call the classifier port |
| `SEND_CONTINUATION` | send the mode corrective prompt through `promptAsync` |
| `VERIFY_PROMPT` | confirm the mode corrective prompt is persisted |
| `WRITE_TRACE` | send one mode-appropriate status line through `prompt` with `noReply` |
| `WRITE_DECISION` | append audit record |
| `SHOW_TOAST` | call `tui.showToast` |

Effects execute in order.

An effect failure produces `EFFECT_ERROR`.

`EFFECT_ERROR` sets phase `ERROR` and writes a visible error decision.

## 8. Adapter Flow

### 8.1 Busy

1. Receive `session.status` with `busy`.
2. Validate the session identity.
3. Increment the session generation. The generation increments on every busy
   event and on every new real-user cycle.
4. Abort an in-flight classification. An aborted classification enqueues
   `CANCELLED` and never enqueues `VERDICT`.
5. Enqueue `STATUS_BUSY`.

### 8.2 Idle

1. Receive `session.status` with `idle`.
2. Restore the session state before building context.
3. Load messages and todos.
4. Select the newest moderated assistant.
5. Build a `TurnFact` with these facts:
   - `assistantID`
   - `userMessageID`
   - `agentMode`
   - `todosOpen`
   - `terminal`
   - `duplicate`
   - `compaction`
   - `assistantError`
   - `userNewer`
   - `moderatorTrace`
   - `planMode`
   - `rootBlocked`
   - `blockerDiscussion`
   - `newCycle`
6. Resolve the real user ancestor.
7. Enqueue `NEW_USER_CYCLE` when the real user identity changed.
   - `branchOfBlocker` is true when the new user belongs to the blocker branch.
8. Enqueue `TURN_ENDED`.

### 8.3 Context Load

1. Restore the session state before building context.
2. `LOAD_CONTEXT` loads the target assistant and todos.
3. Verify the assistant identity still matches `inflightAssistantID`.
4. Build `ContextFact`.
5. Enqueue `CONTEXT_LOADED`.

### 8.4 Classification

1. `CLASSIFY` reloads messages and todos.
2. Verify the target assistant is still newest, terminal, and error-free.
3. Verify no newer real user message exists.
4. Verify the session generation did not change.
5. A null real-user ancestor does not skip `CLASSIFY`.
6. Build classifier input.
7. Call the classifier port with an abort signal.
8. Enqueue `VERDICT` with the classifier verdict and the response `agentMode`.
9. On abort, enqueue `CANCELLED`.
10. On error, enqueue `EFFECT_ERROR`.

### 8.5 Continuation

1. `SEND_CONTINUATION` sends one message with two base parts and, when the
   current todo list is non-empty, a third part:
   - synthetic directive
   - visible note
   - visible todo list (`formatTodoList`)
2. In `build` mode the directive tells the agent to continue the unfinished
   work and report a blocker when progress needs the user or an operator.
3. In `answer` mode the directive tells the agent to answer the user's
   question without implementation work. It does not mention unfinished build
   work.
4. Both parts carry `metadata.moderation = true`.
5. The adapter records the created message identity.
6. Enqueue `CONTINUATION_PERSISTED` with the same mode.
7. `VERIFY_PROMPT` polls the session for the mode-matching directive.
8. A missing prompt after the timeout produces `EFFECT_ERROR`.

### 8.6 Trace

1. `WRITE_TRACE` sends one passive status line with `noReply`. Work-remains
   traces (`AGENT_CONTINUING`, `AGENT_STALLED`, escalation) append the current
   todo list before the classifier footer when it is non-empty.
2. The adapter records the created message identity.
3. Moderator message identities are excluded from real user context.
4. Enqueue `TRACE_PERSISTED`.

### 8.7 Compaction

1. `experimental.session.compacting` enqueues `COMPACTION_STARTED`.
2. `session.compacted` enqueues `COMPACTION_COMPLETED`.
3. `experimental.compaction.autocontinue` enqueues
   `COMPACTION_COMPLETED`.
4. Compaction does not change the real-user cycle.

## 9. Context Derivation

### 9.1 Assistant Selection

Select the newest assistant message in chronological order.

Include plan, compaction, and empty text.
Eligibility names the skip. The selector does not hide it.

### 9.2 Real User Selection

Walk `parentID` from the assistant upward.

Skip:

- injected moderator continuations
- moderator status lines
- synthetic moderation parts
- synthetic compaction notes
- summary messages
- messages outside the branch

Reject a parent cycle with an explicit error.

### 9.3 Prompts

Collect real user prompts in the current cycle.

Return the continue sentinel for an empty or whitespace-only latest prompt.

### 9.4 Tool Activity

Collect completed and failed tool parts on the current branch.

Format each entry as `<tool>:<status>`.

Keep at most 20 entries from the current cycle.

### 9.5 Agent Mode Messages

The adapter appends one mode message for a moderated response.

```text
build   The agent is in build mode.
answer  The agent is answering a user question. Judge only whether the question was answered; earlier build todos do not require work.
```

Mode messages select the judgment rule and the continuation text.

They never override a verdict.

`AGENT_BLOCKED` stands in every mode.

Plan and compaction responses are excluded before classification.

### 9.6 Plan Mode

Plan mode is true when:

- `info.agent == "plan"`, or
- `info.mode == "plan"`

### 9.7 Compaction

Compaction is true when:

- `info.summary == true`, or
- `info.agent == "compaction"`, or
- `info.mode == "compaction"`

### 9.8 Root Block

Detect a fenced shell-like code block.

A root block is present when a `sudo` command token appears inside that block.

A `sudo` mention in normal prose is not a root block.

### 9.9 User Note Injection

The plugin reads `options.json` next to the installed bundle.

The option is `userNote`, a non-empty path to the configured note file.

When `userNote` is absent, injection is disabled. When it is present and
unreadable, plugin startup fails with a visible error.

On `experimental.chat.messages.transform`, the plugin appends one synthetic text
part to every user message in the in-memory request projection:

```text
Moderator (user-note): <configured file contents>
```

The part has `synthetic: true` and no persisted form.

The hook runs on every provider turn. It keeps no state across turns.

The note is bounded to 16384 bytes. An oversized note fails startup.

The configured note tells the agent to track current work with the `todowrite`
tool.

## 10. Classifier

### 10.1 Generate Call

The classifier imports `LLM.generate` and calls it once per selector in the same process.

It does not spawn `bun` or any other process.

The selector is `provider/model` from `models.json`.

The provider block in `opencode.jsonc` supplies `baseURL` and headers.

The OpenCode auth store supplies that provider's key.

The call sets `x-opencode-session` to the working session id so the gateway can route it.

That header does not create a session.

There is no moderator URL variable.

`opencode run` is not used. It creates a session.

The request carries the selected route, the system prompt, the case state, and one verdict tool.

The tool schema allows only the six legal decision and reason pairs.

The system prompt includes one exact tool-call example.

A text reply is a format failure.

The call writes no session and no transcript.

The call sets `temperature` to 0 so the same input produces a repeatable
verdict.

The verdict is stored only in `decisions.jsonl`.

### 10.2 Selector Order

The runtime tries selectors in list order.

A valid verdict stops the list.

Each model entry in `models.json` carries `attempts` (default 3) and
`retryDelayMs` (default 1000). A transport failure retries the same selector
after `retryDelayMs`, up to the entry's `attempts`.

A prompt or format failure moves to the next selector and does not retry.

A timeout moves to the next selector. After the list is exhausted, a timeout
starts another cycle. `MODERATOR_TIMEOUT_CYCLES` is the cycle limit. The
default is 3. A format failure does not start another cycle.

When every selector is exhausted, the runtime fails closed with a moderation
error.

The runtime never reports completion after an exhausted list.

The audit records the selector, attempts, every failed attempt, and model
response identity.

### 10.3 Prompt

The system prompt is an ordered procedure.

1. Operator handoff.
2. User handoff.
3. User stop.
4. Complete.
5. Continuing.
6. Stalled.

Rule 3 halts the work itself: stop, quit, cancel, abandon, or wait.

A demand about reporting is not a halt. "Do not report until it is done" and
"no updates, just finish" mean keep working.

A reporting demand with a named next action is continuing. Without one it is
stalled.

A question that merely asks permission to continue the agent's own remaining
work, or offers to stop, is not a user handoff: nothing is waiting on the user.
With remaining work and no self-named next action it is stalled. Inviting
correction of a choice the agent already made and implemented is likewise not a
handoff. A response that states continuing needs the user's input and poses a
substantive decision the agent cannot make itself is a user handoff, even when it
names no next action.

An operator handoff wins even when the response reports the setup or launch is
done: "Ready for your test" after launching, when the user asked to test, is a
handoff. A delivered result with caveats or unverified details is complete;
caveats are not remaining work. In answer mode, naming the file or check that
would verify a grounded "I don't know" is not a user handoff.

The prompt contains short examples for:

- operator handoff with a report request
- user decision question
- complete work
- remaining work
- no progress
- permission to continue own work is stalled
- a substantive decision the agent cannot make itself is a user handoff
- user stop
- a reporting demand classified as continuing or stalled
- self-answered question
- next command left to the operator
- an agent retry command that the agent can run itself
- an answer-mode response that answers the question
- an answer-mode refusal or evasion
- a build-mode answer to a user question with earlier work remaining

The prompt states that the assistant response is the decision target.

The prompt states that an empty user message is a continue sentinel.

The prompt states that an `answer` response is judged only on whether it
answers the user's question. Open build todos are not remaining answer work.

The prompt states that a build-mode answer to a user question is complete for
that turn even when earlier work remains.

The prompt does not end with a continue instruction.

### 10.4 Input Layout

The user message contains these sections in order.

1. `The agent's latest response (judge this):` followed by the assistant text
   collected on the backward walk
2. `Tool calls:` name, input, and truncated output for each call on that walk
3. `User request(s):` the chained real user messages that ended the walk
4. `Tracked todos:` the todo list at classification time
5. the mode message for the response agent mode

The tool and todo sections are omitted when empty.

The mode message is always last. In `answer` mode it limits judgment to
whether the user's question was answered.

### 10.5 Context Bound

The walk starts at the judged assistant response and follows `parentID` links
backward. It does not use the flat session list.

Injected moderator notes, synthetic compaction continues, and summary messages
are skipped. They do not end the walk and they are not chained user text.

The walk keeps every assistant message and tool call until the first real user
message. It then keeps immediately preceding real user messages when no
assistant message sits between them. It does not keep assistant messages from
before that chain.

`MODERATOR_TOOL_OUTPUT_CHARS` truncates each tool output. The default is 1024.
The cut is marked. The judged assistant text is not truncated.

`MODERATOR_CTX` is the token limit. The default is 32768. The counted text is
the system prompt plus the sections above. The estimate is `ceil(chars / 4)`
until a tokenizer is wired.

Over the limit, context selection throws. The classifier is not called for that
attempt. No verdict is emitted. The classifier retries with twice the context
budget, and twice again, for three attempts total (1x, 2x, 4x). A status toast
is shown before each retry. When all three attempts are over the limit, the
adapter shows an error toast and writes one `Automated Moderation:` line into
the working session with `noReply: true`.

### 10.6 Verdict Tool

The verdict tool belongs to the classifier request built in 10.1.

The plugin registers no agent-visible tool. Agent sessions see no moderator tool.

Accepted arguments:

```text
decision: AGENT_COMPLETE | AGENT_CONTINUING | AGENT_STALLED | AGENT_BLOCKED | AGENT_STOPPED
reason: WORK_COMPLETE | WORK_REMAINS | NO_PROGRESS | AWAITING_USER | AWAITING_OPERATOR | USER_STOP
```

Only the six valid pairs are accepted.

The parser reads the `moderator_verdict` tool call from the `LLM.generate` response.

It reads the call input and requires exactly `decision` and `reason`.

The parser does not read assistant text as a verdict.

The parser rejects:

- missing tool call
- extra arguments
- invalid decision
- invalid reason
- mismatched pair

### 10.7 Selector Failover

Failover order is defined in 10.2.

The moderator owns transport retries for its own classifier calls. A transport
failure retries the same selector up to its configured `attempts` before the
list advances.

`packages/llm` still retries the HTTP statuses it owns.

The adapter never converts an exhausted list to `AGENT_COMPLETE`.

### 10.8 Timeout

Each classifier prompt has a 30 second timeout.

A timeout is a prompt failure.

A timeout is recorded with its attempt and selector. When every selector
fails, the recorded selector is the last attempted selector.

## 11. Control Policy

| Verdict | Transcript | Prompt | Toast | State |
|---|---|---|---|---|
| checking | none | none | checking | classifying |
| `AGENT_COMPLETE` | one status line | none | complete | idle |
| `AGENT_CONTINUING` | one status line | mode corrective | continuing | continuing |
| `AGENT_STALLED` | one status line | mode corrective | continuing | continuing |
| `AGENT_BLOCKED` | one status line | none | blocked | idle with blocker |
| `AGENT_STOPPED` | one status line | none | user-stop | idle |
| `root-handoff` | one status line | none | operator handoff | idle with blocker |
| `blocker-discussion` | none | none | none | idle with blocker |
| `moderation-escalated` | one status line | none | escalated | idle |
| `moderation-error` | none | none | error | error |

The mode corrective prompt is the build work prompt in `build` mode and the
answer prompt in `answer` mode.

### 11.1 Status Lines

Each ruling is one status line, one blank line, and one footer line.

```text
✅ Automated Moderation: work completion verified.

Classifier Decision (deepseek-v4.1-flash-1017)

⚠️ Automated Moderation: work appears unfinished; continue unless explicitly requested to halt by the operator or the system.

Classifier Decision (deepseek-v4.1-flash-1017)

⚠️ Automated Moderation: answer the user's question; do not perform implementation work.

Classifier Decision (deepseek-v4.1-flash-1017)

❔ Automated Moderation: awaiting user input.

Classifier Decision (deepseek-v4.1-flash-1017)

⏹️ Automated Moderation: halt acknowledged; automation stood down.

Classifier Decision (deepseek-v4.1-flash-1017)
```

The footer is `Classifier Decision (<model>)` when a classifier ran.

The footer is `System Decision` when no classifier ran, including
`root-handoff` and moderation errors.

The operator-handoff line comes from `operator.txt`.

### 11.2 Escalation

`AGENT_CONTINUING` resets the no-progress count.

`AGENT_STALLED` increments the no-progress count.

At the configured escalation limit (`ESCALATION_LIMIT`) in one cycle, the
moderator stops automatic continuation, records `moderation-escalated`, and
writes the status line (`ESCALATION_LINE`), the current todo list when
non-empty, and the classifier footer to the transcript.

A new real user message resets the count.

### 11.3 Mode Messages

The adapter appends the mode message defined in 9.5.

The mode selects the judgment rule and the corrective prompt and status line.

The classifier verdict stands unchanged.

`AGENT_BLOCKED` stands in every mode.

In `answer` mode, open build todos do not make the response continuing or
stalled. Only the answer quality decides.

### 11.4 Blockers

A `root-handoff` or `AGENT_BLOCKED` stores the blocker origin.

A later response in that branch records `blocker-discussion` without a
classifier call.

A response outside the branch clears the blocker.

An `AGENT_COMPLETE` in the blocker branch clears the blocker.

A non-complete verdict applied inside blocker scope follows the Section 11
control policy unchanged. It is never rewritten as `AGENT_COMPLETE` and never
shows the complete toast.

### 11.5 Toast Queue

The adapter owns one in-memory FIFO queue per plugin instance.

Each entry carries its session ID and toast body.

The worker calls `client.tui.showToast` for one entry, then waits for that
entry's duration before the next entry.

A new entry never replaces a visible toast.

The pending queue holds at most 16 entries. A push while full drops the oldest
pending entry.

A session delete removes that session's pending entries.

A show or wait failure calls the moderation error path. The worker then
continues with the next entry.

Durations in milliseconds:

| Toast | Duration |
|---|---|
| checking | 2000 |
| complete, agent-blocked, user-stop, operator-handoff, continuing | 8000 |
| escalated, error | 12000 |

## 12. Audit Persistence

The state directory is:

```text
$XDG_STATE_HOME/moderator/sessions/<sessionID>/
```

It contains:

```text
state.json
decisions.jsonl
```

`state.json` is written atomically through a temporary file and rename.

`decisions.jsonl` is append-only.

Each audit record contains:

```text
timestamp
schemaVersion
sessionID
assistantID
event
decision
reason
previousPhase
nextPhase
ignored
verdict
capture
error
effects
effectResults
previousState
stateSnapshot
```

`capture` holds the selector, attempts, duration, the tool-call input, the exact
case-state prompt sent to the classifier, and the SHA-256 of the system prompt.
The prompt makes every verdict reproducible from the audit record.

Audit records do not contain credentials.

`decision` is the specific name. `reason` is the verdict reason code or the eligibility flag. Do not write a bare `ignored`.

## 13. Replay

The replay commands are:

```text
oc --run-mod [sessionID]
oc --run-mod-force [sessionID]
```

`oc --run-mod` and `oc --run-mod-force` open that session in the working OpenCode process.

`server()` registers hooks and returns. It does not start a server.

Replay reads `session.messages` from that process. Opening a session alone does not replay. An already idle session does not emit `session.status` idle, so that event is not the trigger.

OpenCode keeps reverted messages in `session.messages` until revert cleanup. Every moderator message read therefore excludes messages at or after `session.revert.messageID`, matching what the TUI shows. Reverted traces and reverted incomplete assistants are never treated as live messages.

Replay modes:

| Mode | Trigger | Stored verdict | Trace revert |
|---|---|---|---|
| `--run-mod` | explicit command | reclassify | yes |
| `--run-mod-force` | explicit command | reclassify | no |

The replay flow:

1. Restore the session state before building context.
2. Select the newest terminal assistant from the visible client message list.
3. `--run-mod` reverts the first moderator message after that assistant, which hides it and every message after it, including the last moderation message. `--run-mod-force` does not.
4. Re-read the visible message list after the revert, scope it through the selected terminal assistant, and build context from it. Enqueue `REPLAY` from `IDLE` or `ERROR`. Do not synthesize `STATUS_BUSY`. Call `LLM.generate` in-process.
5. Apply section 8.5 or 8.6. Continuation is one `promptAsync` with two parts, both carrying `metadata.moderation`.
6. Append a `REPLAY` audit record.

A failure shows a toast and writes an audit error. It does not write a verdict
line.

## 14. Entry Points

The server entry point:

1. Reads the user-configurable runtime model source.
2. Registers live moderation hooks.
3. Creates the audit store.
4. Creates the `LLM.generate` classifier.
5. Creates the adapter.
6. Returns the hooks.

The TUI entry point:

1. Reads the OpenCode provider and model registry.
2. Registers `/moderator`.
3. Opens the model picker.
4. Persists the chosen selector at index zero.

Startup fails when the runtime source is missing or invalid.

## 15. Test Plan

### 15.1 Unit

- every state transition
- every rejected event
- every effect list
- every verdict branch
- escalation
- mode message does not override a verdict
- answer-mode continuing and stalled verdicts use the answer corrective prompt
- build-mode continuing and stalled verdicts use the build work prompt
- answer-mode complete verdict with open build todos
- build-mode answer to a user question with earlier work remaining
- blocker scope
- compaction
- state validation
- restore normalization
- context selection
- root-block detection
- classifier parse and selector failover
- verdict tool schema
- verdict parser reads tool input only
- classifier writes no OpenCode session
- selector validation through `client.provider.list()`
- CLI JSONC comment stripping
- replay uses `LLM.generate`
- user note read, oversize rejection, and missing-file rejection
- user note appends exactly once to every user message and never to assistants

### 15.2 Integration

Drive the adapter with an in-memory OpenCode client.

Verify:

- continuation persistence
- trace persistence
- answer-mode continuation uses the answer directive and status line
- build-mode continuation uses the work directive and status line
- duplicate suppression
- stale context cancellation
- user cancellation
- tool-call ignore records `ignored-nonterminal`
- assistant error records `ignored-assistant-error`
- blocker discussion
- compaction
- audit records
- state snapshots
- session-lifetime audit retention
- user note reaches the in-memory request projection only

### 15.3 Transcript end to end

Load every body in `tests/fixtures/`.

Feed each body through `createModeratorAdapter` as an idle turn.

Use the real in-process `generateWithLLM`.

`npm run test:e2e` runs this suite against the live model.

Pass fixture todos through the adapter client.

The suite is at least 100 cases. Every case has one expected decision and one
expected reason.

The suite includes `answer`-mode cases for a grounded answer, a refusal, and a
question that leaves earlier build work open.

That expected pair is the only score.

A classifier-only scorer is not this test.

### 15.4 Replay

Run a real transcript through the replay command.

Verify the verdict, effects, and audit record.

### 15.4 Live End-to-End

Run the installed moderator with a real OpenCode session and the configured
model.

Verify:

- a passing response stays idle
- a failing response continues
- a blocked response stays idle
- a user stop stays idle
- audit records are written
- the user note reaches the upstream request once per user message
- the user note never appears in the persisted transcript

`npm run test:live` runs the isolated note-injection check.

### 15.5 Optional Classifier Evidence

The audited 50-case fixture MAY be run for information.

It is a unit-level classifier evidence fixture, exercised by
`workspace/moderator/tests/classifier-cases.test.ts` against
`workspace/moderator/tests/fixtures/classifier-cases.json`.

Acceptance gates, integration tests, and end-to-end tests are separate
obligations defined elsewhere in this specification.

### 15.6 Model Selection

Verify:

- `/moderator` registers and opens the model picker
- picker selection replaces index zero only
- lower selectors remain unchanged
- selection persists across restart
- selection applies to the next moderation call
- selector file reload on change
- `oc --set-mod` and `oc --set-mod-list` are aliases
- comma-separated parsing
- full-list replacement
- invalid selector rejection
- duplicate selector rejection
- empty list rejection
- atomic write
- installed release remains unchanged

## 16. Migration

1. Build and test `workspace/moderator/`.
2. Add `workspace/scripts/install-moderator`.
3. Add `workspace/config/opencode/moderator/models.template.json`.
4. Add the TUI plugin entry and `/moderator` command.
5. Add `oc --set-mod` and `oc --set-mod-list`.
6. Add `workspace/config/opencode/moderator/user-note.md` and the
   `experimental.chat.messages.transform` hook.
7. Extend `workspace/scripts/install-moderator` to render `options.json` with
   the absolute `userNote` path and to reject an old `agentci.js` entry.
8. Delete `workspace/agentci/`, `workspace/scripts/install-agentci`, the four
   AgentCI Make targets, the bootstrap action, the moon inputs, and the eight
   `workspace/sql/oc_agentci_*.sql` files.
9. Delete the obsolete documents listed in the requirements migration section.
10. Update `docs/README.md`, `REQ-INSTALLER.md`, `SPEC-INSTALLER.md`, and
    `SPEC-OPENCODE-ISOLATED-INTEGRATION-TESTS.md`.
11. Remove the installed `agentci.js`, `.agentci`, `.local-response-moderator`,
    and stale release trees.
12. Commit once.

There is no parity comparison with the old implementation.

The old implementation is broken and is not a behavior oracle.

A failed migration MUST be reported. It SHALL NOT be hidden by keeping both
implementations active.

## 17. Resolved Decisions

- Audit records are retained for the session lifetime.
- No automatic purge runs.
- Session deletion removes the session audit directory.
- AgentCI is retired. There is no `agentci.js` entry and no `.agentci` release
  tree.
- The single plugin is named `moderator`.
- The server entry is `moderator.js`.
- The TUI entry is `moderator-tui.js`.
- The runtime model source stays under `moderator/` to keep selection separate.
- The user note lives at `workspace/config/opencode/moderator/user-note.md`.
- The only surviving AgentCI behavior is the user-note injection.
- Thinking effort is owned by the `oc` wrapper; the plugin leaves it untouched.

## 18. Implementation Choices

- The classifier imports `LLM.generate` and calls it in-process.
- The classifier does not spawn a process.
- The classifier does not create a session.
- The classifier does not start a server.
- The classifier does not write an OpenCode database.
- Control traces still use the plugin client on the working session.
- Audit records live in `decisions.jsonl`.
- Replay is `oc --run-mod` or `oc --run-mod-force` in the working OpenCode process.
- Replay classifies with `LLM.generate`.

## 19. Path Access Moderation

The moderator intercepts `permission.asked` events with
`permission: "external_directory"`. These are path / directory access requests
that would otherwise prompt the user / OpenCode UI. The declared `permission.ask`
plugin hook is not triggered by this OpenCode build, so interception is on the
event stream and approval uses the SDK reply call
`postSessionIdPermissionsPermissionId` with `body.response: "once"`.

Classification uses a dedicated `moderator_path` tool returning
`{decision: SAFE | UNDETERMINED, reason}` and the same ordered selector list as
the completion classifier. The generate call carries the path input schema
(`PATH_INPUT_SCHEMA`); the completion classifier carries `VERDICT_INPUT_SCHEMA`.
The prompt carries safe examples (`/opt/`, `/tmp/`,
specific home paths, one individual project directory) and undetermined examples
(a projects root such as `/WORKSPACE-FM/projects` or any relative path / glob
resolving there, a whole workspace root, the home root, anything unclear).

Each permission request is handled at most once. `moderatePathAccess` keeps an
in-flight set and a decided map keyed by `sessionID:permissionID` (decided entries
expire after ten minutes); a repeated delivery of the same id returns without
classifying, replying, tracing, or toasting. The audit capture records the
permission id.

The base instruction names `/tmp/*` and `/opt/*` as explicitly safe scratch roots
and states that a glob confined to a scratch root is safe, judging access scope
rather than the command run under it. A trailing `/*` glob is allowed anywhere
except at the root level of the user's home (`~`) or a projects root; a glob inside
one individual project directory (for example
`/WORKSPACE-VM/projects/SC2/*`) is safe, while a glob over the projects root or the
home root is undetermined. A user-controlled list is read per request
from `moderator/safe-directories.yaml` (config root) via `readSafeDirectories`
and appended to the instruction as "User-approved safe directories". The template
seeds `/tmp/*`, `/opt/*`, and scratch / work globs such as
`/mnt/ws-fast/*/scratch/*`; `install-moderator` seeds the file if absent. A missing
file yields an empty list; a malformed file fails the classification. OpenCode's
own permission rules remain the deterministic allow/ask/deny layer.

Aggregation: `queuePathAccess` buffers `permission.asked` requests per session
over `PATH_BATCH_WINDOW_MS` (400 ms). On flush, `moderatePathAccessBatch` issues
one ruling over the union of buffered patterns, replies the verdict to every
buffered permission id, and writes one trace, toast, and audit record carrying
`permissionIDs`, `cachedIDs`, and `approvedIDs`. A broad pattern anywhere in the
batch makes the whole batch undetermined. Requests arriving after the flush form
the next batch.

Approval cache: a `SAFE` ruling records each approved pattern in a per-session
cache (`path-cache.json` in the session state directory) with an expiry of
`max(5 min, extend_minutes)`. The classifier may set `extend_minutes` (integer >=
0) in its verdict; the five-minute floor is never reduced. A later request whose
patterns all match live cache entries auto-approves without the classifier and is
excluded from the classified batch. Entries are scoped to the earning
`sessionID` and pruned on load/save.

Locked location and root moderation: the safe-directory list and the approval
cache must live in a locked, root-owned location the agent cannot write, and all
moderation must run in a root process. The present in-agent plugin and its
agent-owned `$XDG_STATE_HOME/moderator/sessions` tree are interim; migrating them
to a root-owned moderation service is a pending requirement (REQ 213).

A deterministic veto runs before approval: patterns covering a projects root, the
workspace root, or the home root are never auto-safe even when the model says
`SAFE`.

Outcomes:

- `SAFE` and not broad: reply `once`, write a transcript trace
  (`path access classified safe; approved`), show a success toast, append audit.
- `UNDETERMINED`, broad, or any classifier failure / timeout / missing reply
  capability: do not reply (the UI asks as usual), write a transcript trace
  (`moderator could not classify path access as safe; awaiting user decision`),
  show a warning toast, append audit.

Path moderation is independent of the completion FSM; it does not change
completion phases or continuation.
