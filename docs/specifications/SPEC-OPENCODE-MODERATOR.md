# Specification: OpenCode Response Moderator

**Document ID:** WS-SPEC-OPENCODE-MODERATOR-v1.0
**Status:** Active
**Date:** 2026-11-12
**Requirement:** `docs/requirements/REQ-OPENCODE-MODERATOR.md`
**Supersedes:** SPEC-AGENTCI-RESPONSE-MODERATION, SPEC-OPENCODE-RESPONSE-MODERATOR,
and SPEC-AGENTCI

## 1. Purpose

This specification defines the single OpenCode response moderator.

The package lives at `workspace/moderator/`. It owns completion moderation,
operator goals, and the per-turn user-note injection. AgentCI is retired.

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
    classifier.ts     in-process generateWithLLM caller
    alignment.ts      multi-step Task Alignment moderator and tool loop
    alignment-tools.ts read-only filesystem and internet tools
    alignment-hook.ts todowrite validation hook
    prompt-identity.ts session agent/model preservation for moderator prompts
    prompt.ts         classifier and Task Alignment prompts
    config.ts         runtime model configuration
    model-select.ts   shared model selector persistence
    audit.ts          state and audit persistence
    adapter.ts        event wiring, effect execution, and replay
    toast-queue.ts    serialized in-memory toast queue
    goals.ts          protected operator goal chain resolution
    user-note.ts      per-turn user-note injection
    cli.ts            replay command entry point
    server.ts         OpenCode server plugin entry point
    tui-session-id.tsx  sidebar session ID section
    tui.ts            OpenCode TUI plugin entry point
  tests/
    fixtures/classifier-cases.json
    fixtures/regressions/
    user-note.test.ts
    goals.test.ts
    fsm.test.ts
    context.test.ts
    classifier.test.ts
    adapter.integration.test.ts
    toast-queue.test.ts
    messages-inject.live.ts
```

Configuration lives under `workspace/config/opencode/moderator/`:

- `moderator.template.json`
- `safe-directories.yaml`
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
- `tool.execute.before` for `todowrite` Task Alignment only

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

The classifier port calls `generateWithLLM` in-process.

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

### 3.7 Task Alignment Port

The alignment port runs an in-process multi-step tool loop.

```text
align(selectors, input, generateTools, signal) -> AlignmentOutcome
validateTodoWrite(client, sessionID, proposedTodos, selectors, generateTools) -> AlignmentOutcome
```

`AlignmentOutcome` contains `action`, `feedback`, `selector`, and optional
`error` and `failures`.

Actions are `prompt_agent` and `show_user` for the `stall` trigger, and `allow`
and `block` for the `todowrite` trigger.

The port calls `generateToolsWithLLM` (`src/generate.ts`) in-process.
It uses the shared `config.json` selectors and provider routes.

## 4. Runtime Configuration

One file owns every moderator runtime parameter:

```text
$XDG_CONFIG_HOME/opencode/moderator/config.json
```

The installer seeds it from
`workspace/config/opencode/moderator/moderator.template.json`.

The schema is:

```text
models: non-empty ordered provider/model selectors
modelDefaults: { attempts >= 1, retryDelayMs >= 0 }
reasoningEffort: none|minimal|low|medium|high|xhigh|max
timeouts: { classifierMs, pathAccessMs, alignmentStepMs }
retries: { classifierTimeoutCycles, contextLimitAttempts,
           continuationVerifyAttempts, continuationVerifyIntervalMs }
limits: { contextTokens, toolOutputChars, alignmentSteps, escalationLimit,
          goalBytes, userNoteBytes }
alignmentTools: { maxOutputChars, maxGlobResults, maxGrepMatches,
                  maxGrepFileBytes, webFetchTimeoutMs, webSearchTimeoutMs }
pathAccess: { batchWindowMs, cacheFloorMs, dedupTtlMs }
toasts: { maxPending }
```

Defaults:

- `modelDefaults`: attempts 3, retryDelayMs 1000.
- `reasoningEffort`: `low`.
- `timeouts`: classifierMs 90000, pathAccessMs 90000, alignmentStepMs 90000.
  Each timeout is per classifier attempt, path-access attempt, or Task
  Alignment model step.
- `retries`: classifierTimeoutCycles 3, contextLimitAttempts 3,
  continuationVerifyAttempts 20, continuationVerifyIntervalMs 100.
- `limits`: contextTokens 32768, toolOutputChars 1024, alignmentSteps 256,
  escalationLimit 32, goalBytes 16384, userNoteBytes 16384.
- `alignmentTools`: maxOutputChars 24000, maxGlobResults 200,
  maxGrepMatches 100, maxGrepFileBytes 1000000, webFetchTimeoutMs 15000,
  webSearchTimeoutMs 25000.
- `pathAccess`: batchWindowMs 400, cacheFloorMs 300000, dedupTtlMs 600000.
- `toasts`: maxPending 16.

Rules:

- `models` MUST be a non-empty ordered array.
- Each entry MUST have a non-empty `providerID`.
- Each entry MUST have a non-empty `modelID`.
- Each entry MAY carry `attempts`, an integer >= 1, defaulting from
  `modelDefaults.attempts`.
- Each entry MAY carry `retryDelayMs`, an integer >= 0, defaulting from
  `modelDefaults.retryDelayMs`.
- The first entry is the top moderator model.
- The default top selector MUST resolve to `deepseek-v4.1-flash-1214`.
- Every selector MUST exist in the OpenCode provider and model registry.
- The runtime receives its parameters only from `config.json`.
- Environment variables MUST NOT override moderator model, timeout, retry,
  context, limit, path, toast, or reasoning-effort settings.
- The runtime MUST NOT call provider APIs directly.
- The runtime MUST NOT read provider credentials.
- Missing or invalid config is an explicit startup error.
- The CLI validates each selector against the OpenCode config provider blocks.
- The CLI accepts `opencode.json` and `opencode.jsonc`.
- The CLI strips comments and trailing commas before parsing.

The plugin reads this file at startup.

`/moderator` replaces only the first entry and preserves every non-model
setting.

`oc --set-mod` and `oc --set-mod-list` replace the full list and preserve every
non-model setting.

The installed release is never edited.

### 4.1 Installer

The installer MUST:

- Build the bundle from source with `npm run build`.
- Install dependencies with `npm ci`.
- Seed `config.json` from `moderator.template.json`.
- Migrate prior `$XDG_CONFIG_HOME/opencode/moderator/models.json` selectors
  into `config.json` when `config.json` is absent and the prior file exists.
- Validate the seeded or migrated `config.json`.
- Render `options.json` next to the bundle with the absolute `userNote` path.
- Create a versioned release directory.
- Verify bundle, TUI, options, and user-note presence.
- Register both the server and TUI plugin entries.
- Add the TUI entry to `$XDG_CONFIG_HOME/opencode/tui.json`.
- Verify the TUI entry in `tui.json`.
- Activate the release through an atomic symlink change.
- Compare the installed bundle, TUI, options, and runtime source with the source
  on verify.
- Refuse to replace non-moderator plugin entries.
- Refuse to install when an old `agentci.js` entry or `.agentci` tree exists.

A failed build, failed config check, failed note check, or failed verification
MUST fail the install.

### 4.2 Model Selection Command

The TUI plugin registers `/moderator` through `api.command.register`.

The command opens `api.ui.DialogSelect`.

The options come from `api.state.provider`.

The chosen selector replaces only the first entry in
`$XDG_CONFIG_HOME/opencode/moderator/config.json`.

Every other config field and the remaining entries stay in order.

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
phase                    IDLE | OBSERVING | CLASSIFYING | ALIGNING | CONTINUING | ERROR
inflightAssistantID      assistant under moderation
lastTerminalAssistantID  last moderated terminal assistant
realUserCycleID          current real user message identity
consecutiveNoProgressCount
blocker                  null | { reason: AWAITING_USER | AWAITING_OPERATOR, originUserID }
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
| `ALIGNMENT_RESULT` | `ALIGNING` | Task Alignment returned an action and feedback |
| `CANCELLED` | all | user superseded or cancelled the work |
| `PROMPT_PERSISTED` | `CONTINUING` | a corrective or Task Alignment prompt is durable; `prompt` names which |
| `NEW_USER_CYCLE` | all | real user started a new cycle |
| `COMPACTION_STARTED` | all | compaction began |
| `COMPACTION_COMPLETED` | all | compaction finished |
| `TRACE_PERSISTED` | all | transcript status is durable |
| `EFFECT_ERROR` | all | an effect failed |
| `REPLAY` | `IDLE`, `ERROR` | explicit replay classifies without a busy event |

Events outside their accepted phase produce `ignored-outside-phase`.
The phase does not change. The audit `reason` is `outside-phase`.

`NEW_USER_CYCLE` writes `new-user-cycle`.
`CANCELLED` writes `cancelled` and resets to `IDLE` without follow-up effects.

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
| `ALIGN_TASKS` | call the Task Alignment port for the `stall` trigger |
| `SEND_ALIGNMENT` | send Task Alignment guidance through `promptAsync` |
| `SEND_CONTINUATION` | send the mode corrective prompt through `promptAsync` |
| `VERIFY_PROMPT` | confirm the mode corrective prompt or Task Alignment prompt is persisted |
| `WRITE_TRACE` | send one status line through `prompt` with `noReply`; carries a verdict, an explicit `line`, an error, or an `alignment` ruling, and at least one of them |
| `WRITE_DECISION` | append audit record |
| `SHOW_TOAST` | call `tui.showToast` |

Effects execute in order.

An effect failure produces `EFFECT_ERROR`.

`EFFECT_ERROR` sets phase `ERROR` and writes a visible error decision.

## 8. Adapter Flow

### 8.1 Busy

1. Receive `session.status` with `busy`.
2. Validate the session identity.
3. Clear the session user-cancelled flag.
4. Increment the session generation. The generation increments on every busy
   event, on every new real-user cycle, and on user cancellation.
5. Abort an in-flight classification. An aborted classification enqueues
   `CANCELLED` and never enqueues `VERDICT`.
6. Enqueue `STATUS_BUSY`.

### 8.2 Idle

1. Receive `session.status` with `idle`.
2. Restore the session state before building context.
3. Load messages and todos.
4. Select the newest moderated assistant.
4a. If its error name is `MessageAbortedError`, treat the event as user
    cancellation and stop before enqueueing `TURN_ENDED`.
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

1. `SEND_CONTINUATION` sends one message with one or two parts:
   - synthetic directive carrying the mode continuation line, continuation note,
     and classifier footer
   - when the goal chain (`formatGoals`) or the todo list (`formatTodoList`)
     is non-empty, one context part carrying the goal chain above the todo list
     and the classifier footer. The mode status line is not repeated; it appears
     once, in the directive.
2. In `build` mode the directive tells the agent to continue the unfinished
   work and report a blocker when progress needs the user or an operator.
3. In `answer` mode the directive tells the agent to answer the user's
   question without implementation work. It does not mention unfinished build
   work.
4. Every part carries `metadata.moderation = true`. Goals and todos appear once
   in the single context part. No separate continuation trace is written.
5. The adapter records the created message identity.
6. Enqueue `PROMPT_PERSISTED` with `prompt: continuation` and the same mode.
7. `VERIFY_PROMPT` polls the session for the mode-matching directive.
8. A missing prompt after the timeout produces `EFFECT_ERROR`.

### 8.6 Trace

1. `WRITE_TRACE` sends one passive status line with `noReply` for complete,
   blocked, stopped, root-handoff, and escalation outcomes. Escalation appends
   the current goal chain above the current todo list before the classifier
   footer when either is non-empty. The goal chain appears even when the todo
   list is empty. `AGENT_CONTINUING` and `AGENT_STALLED` write no separate trace;
   their single continuation message carries the visible ruling.
2. The adapter records the created message identity.
3. Moderator message identities are excluded from real user context.
4. Enqueue `TRACE_PERSISTED`.

### 8.7 Compaction

1. `experimental.session.compacting` enqueues `COMPACTION_STARTED`.
2. `session.compacted` enqueues `COMPACTION_COMPLETED`.
3. `experimental.compaction.autocontinue` enqueues
   `COMPACTION_COMPLETED`.
4. Compaction does not change the real-user cycle.

### 8.8 User Cancellation

1. Treat `message.updated` with an assistant `info.error.name` of
   `MessageAbortedError`, `session.error` with that error name, and a persisted
   newest assistant with that error as user cancellation.
2. Increment the session generation, abort active classification or Task
   Alignment, clear pending moderation events, mark the session user-cancelled,
   and enqueue `CANCELLED` at the front of the queue.
3. Skip remaining moderator side effects and stale follow-up events while the
   session is user-cancelled. Do not classify an older assistant.
4. The next `STATUS_BUSY` event or real user cycle clears the user-cancelled
   flag.
5. User cancellation never writes a trace, continuation, Task Alignment
   prompt, or toast.

## 9. Context Derivation

### 9.1 Assistant Selection

Select the newest assistant message in chronological order.

Include plan, compaction, and empty text.
Eligibility names the skip. The selector does not hide it.

### 9.2 Real User Selection

OpenCode stores user messages without a `parentID` and parents every assistant
step to the latest user message. Parent links therefore cannot reach earlier
steps or earlier requests. `selectWindow` selects by message order, after
reverted messages are removed.

The current turn is every assistant step after the latest real user message, up
to the judged response. The latest non-empty step text is the response. Earlier
step texts are returned separately and are context only.

Skip:

- injected moderator continuations
- moderator status lines
- synthetic moderation parts
- synthetic compaction notes
- compaction markers (a user message with a `compaction` part)
- summary messages

Skipped messages do not end the turn.

`realUserAncestor` follows `parentID` to name the cycle origin. When the chain
ends at a skipped message, the origin is the nearest earlier real user message.
It rejects a parent cycle with an explicit error.

### 9.3 Prompts

Collect real user prompts in chronological order. Attached files, subtasks, and
`!shell` runs are described on their own lines.

Always keep the latest real user prompt. Add older prompts while their combined
text stays within one quarter of the character estimate implied by
`limits.contextTokens` at four characters per token. Omit older prompts beyond
that budget and state how many were omitted.

Return the continue sentinel for a prompt with no text and no attachment.

### 9.4 Tool Activity And User Decisions

Collect every tool part of the current turn in chronological order. Format each
entry as `<tool> status=<status> input=<input> output=<output>`, followed by
`error=<error>` for a failed call. Input, output, and error are each cut at
`limits.toolOutputChars`.

Collect user decisions from the whole session:

- a completed `question` call, from `state.metadata.answers`
- a dismissed question, from `state.error`
- a rejected permission, from `state.error`, with the user's feedback if given

A denial by a standing permission rule is not a user decision.

A child session also receives the requests and decisions of every parent
session. A parent session cycle or a failed parent load fails closed.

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

### 9.10 Operator Goals

The protected goals root is fixed at
`/etc/workspace-guard/opencode/goals`. It is operator-owned and is never read from
`options.json` or an environment variable.

The tree mirrors absolute paths. For path `P`, the mirror is
`/etc/workspace-guard/opencode/goals/<P without leading slash>`.

Goal files:

- `GOALS.md` at a directory mirror: applies to that directory subtree.
- `GOALS.md` at a file mirror: applies to that file.
- `<sessionID>_GOALS.md` at a directory mirror: session-specific goals for
  that directory subtree.

Resolution for a session and target path walks ancestors from `/` to the target.
At each directory it reads `GOALS.md` then `<sessionID>_GOALS.md` when present.
For a file target it reads the file-path `GOALS.md` last. Missing paths and
files are skipped. Each file is a regular file inside the protected root, bounded
to 16384 bytes. Escaping symlinks, unreadable files, and oversized files fail
visibly.

The goal chain is ordered broad to specific and keeps source path labels.
Specific goals narrow broader goals when they conflict.

The classifier treats the goal chain as part of its completion and halt ruling.
It checks applicable goals before `AGENT_COMPLETE` and before accepting a halt as
justified. A user-requested or user-expected halt is `AGENT_STOPPED` /
`USER_STOP` even when goals remain. A non-user halt is justified only by
satisfied goals (`AGENT_COMPLETE`) or a genuine blocker (`AGENT_BLOCKED`). An
unmet concrete goal with no user halt requires continuing: `AGENT_CONTINUING`
when the agent names its own next action, otherwise `AGENT_STALLED`. A claim that
the work is done or stopped does not override an unmet goal.

Whenever the moderator reads `session.todo`, it also resolves the goal chain for
that session and working directory. The goal chain is prepended above the todo
list in classifier input (`Goals:` before `Tracked todos:`), in the single
visible work-remains continuation message, in escalation traces, and in
path-access classifier input.
The chain is included when non-empty even when the todo list is empty.

On `experimental.chat.messages.transform`, the plugin also appends the goal chain
for the message session and working directory as a synthetic text part after any
user-note part:

```text
Moderator (goals): <goal chain>
```

The part is never persisted. The working directory comes from explicit session
message metadata. A missing session or working directory is an explicit error.

## 10. Classifier

### 10.1 Generate Call

The classifier calls `generateWithLLM` once per selector in the same process.

It does not spawn `bun` or any other process.

The selector is `provider/model` from `config.json`.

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
verdict. Every moderator model call sets
`providerOptions.openai.reasoningEffort` from `config.json`; the default is
`low`.

The verdict is stored only in `decisions.jsonl`.

### 10.2 Selector Order

The runtime tries selectors in list order.

A valid verdict stops the list.

Each model entry in `config.json` carries `attempts` and `retryDelayMs`,
defaulting from `modelDefaults`. A transport failure retries the same selector
after `retryDelayMs`, up to the entry's `attempts`.

A prompt or format failure moves to the next selector and does not retry.

A timeout moves to the next selector. After the list is exhausted, a timeout
starts another cycle. `retries.classifierTimeoutCycles` is the cycle limit;
default 3. Each classifier attempt uses `timeouts.classifierMs`, default 90000.
A format failure does not start another cycle.

When every selector is exhausted, the runtime fails closed with a moderation
error.

The runtime never reports completion after an exhausted list.

The audit records the selector, attempts, every failed attempt, and model
response identity.

### 10.3 Prompt

The system prompt is an ordered procedure.

1. Operator handoff.
2. User handoff.
3. User stop or expected halt.
4. Complete, after checking applicable goals.
5. Continuing, including unmet concrete goals.
6. Stalled, including unmet concrete goals with no self-named next action.

Rule 3 halts the work itself: stop, quit, cancel, abandon, or wait. A user
instruction that limits work to a stated point, asks the agent to stand down, or
withdraws the remaining work also makes a halt expected. A user-requested or
user-expected halt wins even when goals remain.

A demand about reporting is not a halt. "Do not report until it is done" and
"no updates, just finish" mean keep working.

A reporting demand with a named next action is continuing. Without one it is
stalled.

Commits and pushes are system-managed. The moderator MUST NOT require, advise,
enforce, or judge commit or push work. It ignores staged, uncommitted,
committed, and pushed status, and git commit or push commands, when deciding
completion, remaining work, next actions, or handoffs. Commit or push status is
never remaining work, completion by itself, an operator handoff, or the agent's
next substantive action.

Goals are operator requirements. Read the goal chain broad to specific; a more
specific goal narrows a broader goal on conflict. Before complete, check every
applicable goal. The response must satisfy each required goal outcome, check, or
constraint. A response that says done, complete, or stopped does not win over an
unmet concrete goal. With an unmet goal and no user stop or handoff, use
continuing when the agent names its own next action and stalled otherwise.

A non-user halt is justified only when applicable goals are satisfied or a real
user or operator blocker exists. A voluntary halt with an unmet concrete goal
is not justified. In answer mode, goals constrain the answer but do not create
implementation work.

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
- complete work, only after satisfying applicable goals
- remaining work, including unmet goals
- no progress, including unmet goals with no next action
- a claimed completion or voluntary halt blocked by an unmet goal
- a user-requested or expected halt with goals remaining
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
that turn even when earlier work remains, unless an operator or user handoff
applies or an applicable goal requires work for the answer. A first-person
commitment to take the agent's own next action now, including to fix, trace,
verify, or continue the work, is continuing. A status summary that merely lists
remaining work or a retry command while answering the question remains complete.

The prompt does not end with a continue instruction.

### 10.3.1 Brevity

Every moderator system prompt that emits free text or permits tool calls carries
the same mandatory brevity block:

- use the fewest words possible;
- no filler, preamble, restating, summaries, or explanation;
- do not narrate tool calls or reasoning;
- emit only required tool fields;
- omit every word that does not change the decision or next action.

The classifier and path-access prompts forbid prose outside the tool call. The
path-access reason is at most 12 words. Task Alignment feedback is imperative and
at most two short sentences and 32 words. Free-text tool schema descriptions
repeat the terse-output rule.

### 10.4 Input Layout

The user message contains these sections in order.

1. `The agent's latest response (judge this):`
2. `Earlier assistant text in this turn (context only):`
3. `Tool calls:` as formatted in Section 9.4
4. `User request(s):` the latest request and earlier prompts within budget
5. `User decisions (oldest first):`
6. `Parent session user requests:` and `Parent session user decisions:`
7. `Recent moderator messages (not from the user):` the last 5, 512 characters
   each
8. `Working directory:`
9. the plan-mode line, when the agent is in plan mode
10. `Goals:` the ordered operator goal chain at classification time
11. `Tracked todos:` the todo list at classification time
12. the mode message for the response agent mode

Sections other than the response, the user requests, and the mode message are
omitted when empty. The goal chain precedes the todo list. Completion, stall,
`todowrite`, and path-access moderation all use this layout.

The mode message is always last. In `answer` mode it limits judgment to
whether the user's question was answered.

### 10.5 Context Bound

Selection follows Section 9.2. Each optional section has its own share of the
character estimate, which is four characters per token of the active limit:

| Section | Share |
| --- | --- |
| Tool calls | 1/4 |
| User requests | 1/4 |
| User decisions | 1/8 |
| Earlier assistant text | 1/16 |
| Parent requests | 1/16 |
| Parent decisions | 1/16 |
| Moderator messages | 1/16 |

The rest is left for the response, goals, todos, and system prompt. Each section
keeps its newest entries, always at least one, and states how many older entries
were omitted.

`limits.toolOutputChars` truncates each tool input, output, and error. The
default is 1024. The cut is marked. The judged assistant text is not truncated.

`limits.contextTokens` is the token limit. The default is 32768. The counted
text is the system prompt plus the sections above. The estimate is
`ceil(chars / 4)` until a tokenizer is wired.

Over the limit, context selection throws. The classifier is not called for that
attempt. No verdict is emitted. The classifier retries with twice the context
budget per attempt, up to `retries.contextLimitAttempts` total attempts
(default 3: 1x, 2x, 4x). A status toast is shown before each retry. When all
attempts are over the limit, the adapter shows an error toast and writes one
`Automated Moderation:` line into the working session with `noReply: true`.

### 10.6 Verdict Tool

The verdict tool belongs to the classifier request built in 10.1.

The plugin registers no agent-visible tool. Agent sessions see no moderator tool.

Accepted arguments:

```text
decision: AGENT_COMPLETE | AGENT_CONTINUING | AGENT_STALLED | AGENT_BLOCKED | AGENT_STOPPED
reason: WORK_COMPLETE | WORK_REMAINS | NO_PROGRESS | AWAITING_USER | AWAITING_OPERATOR | USER_STOP
```

Only the six valid pairs are accepted.

The parser reads the `moderator_verdict` tool call from the `generateWithLLM` response.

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

`src/chat-client.ts` retries HTTP 429, 503, 504 and 529 up to twice. It uses only
the platform `fetch`; the installed release loads no code from a source checkout.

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
| `AGENT_CONTINUING` | one corrective message | mode corrective | continuing | continuing |
| `AGENT_STALLED` | one corrective message | mode corrective | continuing | continuing |
| `AGENT_BLOCKED` / `AWAITING_USER` | one status line | none | awaiting user | idle with blocker |
| `AGENT_BLOCKED` / `AWAITING_OPERATOR` | one status line | none | operator handoff | idle with blocker |
| `AGENT_STOPPED` | one status line | none | user-stop | idle |
| `root-handoff` | one status line | none | operator handoff | idle with blocker |
| `blocker-discussion` | none | none | none | idle with blocker |
| `moderation-aligning` | none | none | aligning | aligning |
| `moderation-aligned-agent` | one alignment message | alignment prompt | aligned | continuing |
| `moderation-aligned-user` | one alignment trace | none | aligned | idle |
| `moderation-error` | none | none | error | error |

The mode corrective prompt is the build work prompt in `build` mode and the
answer prompt in `answer` mode.

### 11.1 Status Lines

Each ruling is one status line, one blank line, and one footer line.

```text
✅ Automated Moderation: work completion verified.

Classifier Decision (deepseek-v4.1-flash-1214)

⚠️ Automated Moderation: work appears unfinished; continue unless explicitly requested to halt by the operator or the system.

Classifier Decision (deepseek-v4.1-flash-1214)

⚠️ Automated Moderation: answer the user's question; do not perform implementation work.

Classifier Decision (deepseek-v4.1-flash-1214)

❔ Automated Moderation: awaiting user input.

Classifier Decision (deepseek-v4.1-flash-1214)

⏹️ Automated Moderation: halt acknowledged; automation stood down.

Classifier Decision (deepseek-v4.1-flash-1214)
```

The footer is `Classifier Decision (<model>)` when a classifier ran.

The footer is `System Decision` when no classifier ran, including
`root-handoff` and moderation errors.

The operator-handoff line comes from `operator.txt`.

### 11.2 Task Alignment At The No-Progress Limit

`AGENT_CONTINUING` resets the no-progress count.

`AGENT_STALLED` increments the no-progress count.

At the limit (`ESCALATION_LIMIT`, 32) in one cycle, the moderator stops the
normal corrective continuation, records `moderation-aligning`, and enters
`ALIGNING`. The `ALIGN_TASKS` effect runs Task Alignment with the `stall`
trigger instead of sending `SEND_CONTINUATION`.

Task Alignment returns `prompt_agent` or `show_user` with free-text feedback.

`prompt_agent` injects the feedback and prompts the agent again through
`promptAsync`. The message has a synthetic directive and a visible ruling part:
one synthetic directive and one visible ruling part. Goals and todos appear
once in the visible part. The phase becomes `CONTINUING` and the count resets.

`show_user` writes one passive Task Alignment trace through `session.prompt`
with `noReply`. It does not prompt the agent. The session becomes `IDLE` and
the count resets.

A new real user message resets the count.

### 11.3 Mode Messages

The adapter appends the mode message defined in 9.5.

The mode selects the judgment rule and the corrective prompt and status line.

The classifier verdict stands unchanged.

`AGENT_BLOCKED` stands in every mode.

In `answer` mode, open build todos do not make the response continuing or
stalled. Only the answer quality decides.

### 11.4 Blockers

A `root-handoff` or `AGENT_BLOCKED` stores the blocker origin and the handoff
reason. `root-handoff` stores `AWAITING_OPERATOR`. A verdict stores its reason
code. The reason selects the status line, the toast, and the trace kind
(`awaiting-user` or `awaiting-operator`). A snapshot written before the reason
existed is restored with its earlier `source` mapped: `operator-handoff` to
`AWAITING_OPERATOR`, `agent-blocked` to `AWAITING_USER`.

The deterministic `root-handoff` check stays only while its signal is syntactic:
a literal `sudo` command token inside a fenced code block. It is removed when
the classifier fixture shows the check and the classifier disagree on such a
response.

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
| complete, awaiting-user, user-stop, operator-handoff, continuing | 8000 |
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

Replay reads `session.messages` from that process. Opening a session alone does not replay. An already idle session does not emit `session.status` idle, so that event is not the trigger. The plugin consumes and deletes the replay request environment flags before returning hooks. Each command starts at most one replay per process.

OpenCode keeps reverted messages in `session.messages` until revert cleanup. Every moderator message read therefore excludes messages at or after `session.revert.messageID`, matching what the TUI shows. Reverted traces and reverted incomplete assistants are never treated as live messages.

Replay modes:

| Mode | Trigger | Stored verdict | Trace revert |
|---|---|---|---|
| `--run-mod` | explicit command | reclassify | yes |
| `--run-mod-force` | explicit command | reclassify | no |

The replay flow:

1. Restore the session state before building context.
2. Read the visible client message list and select the newest terminal assistant.
3. `--run-mod` reverts the first moderator message after that assistant, which hides it and every message after it, including the last moderation message. `--run-mod-force` does not.
4. Re-read the visible message list after the revert, scope it through the selected terminal assistant, and build context from it. Enqueue `REPLAY` from `IDLE` or `ERROR`. Do not synthesize `STATUS_BUSY`. Call `generateWithLLM` in-process.
5. Apply section 8.5 or 8.6. Continuation is one `promptAsync` with one or two parts, each carrying `metadata.moderation`.
6. Append a `REPLAY` audit record and clear the in-flight replay flag.
7. If replay is skipped or fails before writing a replacement moderation message, restore the revert state replay changed. A failure also clears the in-flight replay flag.

A failure shows a toast and writes an audit error. It does not write a verdict
line.

## 14. Entry Points

The server entry point:

1. Reads the user-configurable runtime model source.
2. Registers live moderation hooks.
3. Creates the audit store.
4. Creates the `generateWithLLM` classifier and Task Alignment tool loop.
5. Creates the adapter and the `todowrite` Task Alignment hook.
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
- Task Alignment no-progress trigger
- Task Alignment stall actions, selector failover, and tool loop
- Task Alignment read-only filesystem tools, internet tools, and path escape rejection
- Task Alignment `todowrite` PASS, BLOCK, and ERROR traces
- deterministic `todowrite` auto-allow for status-only `in_progress` changes
- Task Alignment traces excluded from real-user context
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
- replay uses `generateWithLLM`
- user note read, oversize rejection, and missing-file rejection
- user note appends exactly once to every user message and never to assistants
- goal chain ancestor order, sparse paths, file goals, and session goals
- goal root escape and symlink rejection, oversize rejection, missing-cwd failure
- goals precede todos in classifier, trace, continuation, and path cases
- reminder injection appends goals per message session and cwd

### 15.2 Integration

Drive the adapter with an in-memory OpenCode client.

Verify:

- continuation persistence
- trace persistence
- answer-mode continuation uses the answer directive and status line
- build-mode continuation uses the work directive and status line
- duplicate suppression
- stale context cancellation
- user cancellation during classification, alignment, and continuation
- idle after a user-aborted assistant sends no follow-up and does not classify an older response
- historical user prompts across assistants and compaction within the prompt budget
- tool-call ignore records `ignored-nonterminal`
- assistant error records `ignored-assistant-error`
- blocker discussion
- compaction
- audit records
- state snapshots
- session-lifetime audit retention
- user note reaches the in-memory request projection only
- goal chain reaches the in-memory request projection and moderation output only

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

### 15.3a Goal Integration End to End

`tests/e2e/goals.test.ts` runs the adapter and reminder hook against real models
with a temporary mirrored goal tree. It verifies broad-to-specific ordering,
session goals, classifier persistence, trace and continuation citation, complete
rulings, path-access input, and reminder projection. It also verifies goal-aware
completion and halt rulings: an unmet goal overrides a claimed completion, an
explicit user halt wins with goals remaining, satisfied goals allow completion,
and a permission-seeking stop with an unmet goal is stalled.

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
3. Add `workspace/config/opencode/moderator/moderator.template.json`.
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

- The classifier calls `generateWithLLM` in-process.
- The classifier does not spawn a process.
- The classifier does not create a session.
- The classifier does not start a server.
- The classifier does not write an OpenCode database.
- Control traces still use the plugin client on the working session.
- Audit records live in `decisions.jsonl`.
- Replay is `oc --run-mod` or `oc --run-mod-force` in the working OpenCode process. Replay consumes its request flags once and restores replay-created revert if no replacement moderation message is written.
- Replay classifies with `generateWithLLM`.

## 19. Path Access Moderation

The moderator intercepts `permission.asked` events with
`permission: "external_directory"`. These are path / directory access requests
that would otherwise prompt the user / OpenCode UI. The declared `permission.ask`
plugin hook is not triggered by this OpenCode build, so interception is on the
event stream and approval uses the SDK reply call
`postSessionIdPermissionsPermissionId` with `body.response: "once"`.

Classification uses a dedicated `moderator_path` tool returning
`{decision: SAFE | UNDETERMINED, reason}` and the same ordered selector list as
the completion classifier. The prompt requires the shared mandatory brevity
block and a reason of at most 12 words. Its model call sets reasoning effort to
`low` through the shared moderator request options. The generate call carries the path input schema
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
- Manual user approval: a `permission.replied` event with `reply` `once` or
  `always` for a tracked `external_directory` request the moderator did not
  auto-approve writes a transcript trace
  (`path access approved by user; approved N pattern(s)`), formatted through
  `rulingText(line, "")` as `System Decision`, and appends a
  `PERMISSION_REPLIED` audit record. The server tracks pending request ids and
  marks auto-approved ids from the path batch callback so moderator approvals
  never produce a duplicate manual trace. Rejections and untracked ids produce
  no additional trace.

Path moderation is independent of the completion FSM; it does not change
completion phases or continuation.

## 20. TUI Sidebar Session ID

The installer registers the absolute `moderator-tui.js` path in
`$XDG_CONFIG_HOME/opencode/tui.json`. TUI plugins have no directory
auto-discovery; without this entry the TUI plugin never loads. The TUI bundle
lives under `$XDG_CONFIG_HOME/opencode/tui-plugins/` because OpenCode loads
files directly under `plugin/` and `plugins/` as server plugins; a TUI bundle
there is imported by the server, which has no Solid runtime. The installer
removes an old `plugins/moderator-tui.js` link and its `tui.json` entry.

The TUI plugin registers the `sidebar_title` host slot. It does not register a
second `sidebar_content` section and does not replace `session_prompt`,
`sidebar_footer`, or host prompts and commands.

The registered plugin uses order `50`. The slot renders the session title on the
first line and the full `props.session_id` directly below it on its own line,
using host theme colors. The ID is always visible, including on session load and
new sessions.

The slot reads `state.session.status(sessionID)` and the session's
`tokens.reasoning` count. A busy session renders an in-progress indicator and
the formatted thinking-token count below the session ID. A retry status renders
the attempt number and the same token count. Idle and absent statuses render no
status line. The status line updates reactively with live status and token
changes.

The displayed values follow the slot props, so route and session changes update
them reactively. JSX uses `@opentui/solid` from the host runtime and is kept
external in the bundle.

The package build must typecheck and bundle the TSX entrypoint. Verification is
the build plus a live sidebar check showing the active session ID beside the
session title.

## 21. Task Alignment

Task Alignment is an in-process multi-step moderator using streamed tool
calling. It reuses the ordered selectors and routes from `config.json`. Each
model step uses `timeouts.alignmentStepMs`, default 90000.

### 21.1 Triggers

It runs in two places:

1. The no-progress limit. When a verdict takes
   `consecutiveNoProgressCount` to `ESCALATION_LIMIT` (32), the FSM enters
   `ALIGNING` with `ALIGN_TASKS` instead of sending the normal corrective
   continuation.
2. The `tool.execute.before` hook. When `input.tool == "todowrite"`, the hook
   validates `output.args.todos` before the tool runs. Every other tool passes
   through untouched.

### 21.2 LLM Tool Loop

The alignment call receives the classifier case context plus the session
working directory and trigger. It exposes exactly five tools:

- `read` - read a text file inside the session working directory.
- `glob` - list matching paths inside the session working directory.
- `grep` - search text lines inside the session working directory.
- `webfetch` - fetch an HTTP or HTTPS URL and return bounded text.
- `websearch` - search the web through the OpenCode websearch provider.

Filesystem paths are resolved against the session working directory. Any path
escape, including a symlink escape, is rejected. Tool outputs are bounded and
marked when truncated.

The loop starts with one user message and allows up to 256 model steps. Each
step may request tool calls. The loop appends the assistant tool-call message
and one tool-result message per call, executes the tools, and asks the model
again. A final `task_alignment` call ends the loop. A step with no final tool
call and no tool calls is a format failure. Exhausting the step limit is a
format failure.

The final tool schema is:

```json
{
  "action": "prompt_agent | show_user | allow | block",
  "feedback": "string"
}
```

For the `stall` trigger only `prompt_agent` and `show_user` are valid. For the
`todowrite` trigger only `allow` and `block` are valid. `block` requires
non-empty feedback. The prompt requires the shared mandatory brevity block and
imperative feedback of at most two short sentences and 32 words.

Selector handling matches the classifier: transport failure retries the same
selector up to its `attempts`, format failure moves to the next selector, and a
timeout moves to the next selector. Each model step has a 30 second timeout.
Exhausting every selector returns an error and fails closed.

### 21.3 Stall Outcomes

`prompt_agent` builds one alignment ruling:

```text
Task Alignment: PROMPT AGENT (stall)

<feedback>

Goals: (when non-empty)

Current todo list: (when non-empty)

Task Alignment Decision (<model>)
```

The adapter sends one `promptAsync` message with two parts:

1. A synthetic directive carrying the ruling and the mode continuation note.
2. One visible ruling part carrying the same ruling.

Both parts carry `metadata.moderation = true`. The phase becomes `CONTINUING`,
the no-progress count resets to zero, and `VERIFY_PROMPT` checks that the
synthetic part starts with `Task Alignment:`.

`show_user` writes the same ruling with `Task Alignment: SHOW USER (stall)` as
one passive trace through `session.prompt` with `noReply`. It does not call
`promptAsync`. The phase becomes `IDLE` and the count resets.

### 21.4 Todo Write Outcomes

The `todowrite` hook builds the alignment case from the current session turn plus
the proposed todo list.

Completed todos from earlier work or earlier phases are historical. Task
Alignment treats them as removable and MUST NOT require the agent to keep them
in the proposed todo list. The validation focuses on open and active todos,
the current objective, truthful completion evidence for newly completed items,
and concrete next steps.

Commits and pushes are system-managed and outside Task Alignment. The prompt
MUST forbid requiring, blocking on, advising, enforcing, or commenting on
commits, pushes, staging, or git commands. Commit-only todos are ignored:
dropping or changing them is always allowed. Mixed todos are judged only on
their substantive work, and block or stall feedback MUST omit commit, push,
staging, and git instructions.

#### Deterministic Auto-Allow

Before calling the model, the hook compares current and proposed todos. It
auto-allows with no LLM call when:

1. Both lists have the same length and order.
2. Every item has identical content and priority.
3. At least one status changes.
4. Every changed status becomes `in_progress`.

Any addition, removal, reorder, content change, priority change, no-op list, or
status change to another value goes through the LLM validation path.

The deterministic result has action `allow`, selector `deterministic`, zero
attempts, and feedback:

```text
Deterministic pass: all tracked task changes move tasks to in_progress.
```

It writes the normal PASS trace with footer
`Task Alignment Decision (deterministic)` and records an audit allow decision.

#### Validation And Traces

The LLM path uses the existing Task Alignment selector failover.

Every result writes one visible passive trace through `session.prompt` with
`noReply`, preserving session identity:

- `allow`: `Task Alignment: PASS (todowrite)`, feedback, goals and
  `TODO status:` when non-empty, and selector footer.
- `block`: `Task Alignment: BLOCK (todowrite)`, feedback, goals and
  `TODO status (not applied):` when non-empty, and selector footer. The hook
  then throws with the feedback and the update does not run.
- validation failure or selector exhaustion: `Task Alignment: ERROR (todowrite)`
  with the error and `TODO status (not applied):`, when session identity is
  available, then fail closed.

`formatTodoTransitions` builds the status block from the stored and proposed
lists:

```text
TODO status:
- [~] -> [x] ⏳5m ⋄ Changed item
- [ ] ⏳0m ⋄ Unchanged item
- [new] -> [ ] Added item
- [x] -> [removed] ⏳0m ⋄ Dropped item
```

The portal shows `[new]` and `[removed]` in bold. The terminal shows plain text,
so the message has no Markdown markers for it. A stored `[PAUSED]` mark is left
out, because the agent is working when it writes the list.

Items match on content, ignoring the todo-timer prefix and one trailing period.
The deterministic pass compares tasks in the same way.
Duplicates pair in order. A proposed item without a timer prefix shows the
stored one. Lines follow the proposed order, with dropped items last.
`cancelled` renders as `[-]`.

`allow` records an audited allow decision and returns without changing the
arguments. `block` records an audited block decision and throws an error
containing the concrete feedback. OpenCode therefore does not execute the
todo update.

A malformed proposed todo list without a session identity cannot write a trace
and blocks the tool call with the visible error.

Standalone traces beginning `Task Alignment:` are excluded from real-user
context so they do not start a new moderation cycle.

### 21.5 Current-Turn Context And Dynamic Expansion

Task Alignment prompt selection anchors on the latest real user message in
chronological session order. When the newest persisted assistant predates that
user message, the prompt window ends at that user message. Older user prompts are
collected in chronological order and kept while they fit the current prompt
budget.

The prompt budget is the current context limit in characters. A limit of
`N` tokens allows one quarter of the `N * 4` character estimate, which equals
`N` characters. The newest prompt is always kept.

`selectWindow` returns all eligible prompts. `buildCaseState` applies the budget
for the active limit. This lets a higher expansion rung add older user messages.

Task Alignment uses the classifier expansion loop:

1. Build the prompt and check the system prompt plus prompt against the current
   limit.
2. On a context-limit error, skip remaining selector attempts for that rung.
3. Double the limit when `retries.contextLimitAttempts` allows another rung.
4. Rebuild the prompt at the new limit so older user messages enter.
5. After the final rung, return the context error. The `todowrite` hook records
   `Task Alignment: ERROR` and fails closed.

The classifier uses the same prompt fitting path at each of its existing
expansion rungs.

### 21.6 Audit

Task Alignment records the stall trigger, alignment result, prompt/trace
persistence, and each `todowrite` allow or block decision in the session audit
log.

## 22. Moderator Message Identity

Every moderator prompt call passes the current session identity. The identity
comes from explicit `session.get` fields:

```text
agent: required non-empty string
model.providerID: required non-empty string
model.id: required non-empty string
model.variant: optional non-default string
```

`loadSessionView` validates this identity and returns it with the session
directory and messages. `loadSessionTurn` carries it into adapter context,
path access, and Task Alignment delivery.

A shared prompt-body builder adds `agent`, `model: { providerID, modelID }`,
and optional `variant` to every moderator message body:

- completion, blocker, operator-handoff, error, and alignment traces
- continuation prompts
- Task Alignment prompts
- path access approval and undetermined traces

No moderator message omits `agent`. Missing identity is an explicit error.
The moderator never lets OpenCode substitute its default agent, usually
`build`, and never changes the session's active agent or model.

OpenCode applies `sessions.setAgentModel` when a prompt omits `agent`, because
`createUserMessage` selects `agents.defaultInfo()`. Passing the session identity
keeps the comparison unchanged and prevents that mutation.

Tests assert that every `prompt` and `promptAsync` body carries the original
`agent`, model, and variant for plan-mode sessions.
