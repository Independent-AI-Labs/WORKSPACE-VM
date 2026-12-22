# SPEC-OPENCODE-AGENT-CONTROL-BRIDGE: OpenCode Agent Control Bridge

**Document ID:** WS-SPEC-OPENCODE-AGENT-CONTROL-BRIDGE-v1.0
**Date:** 2026-12-19
**Status:** Superseded by [SPEC-OPENCODE-SESSION-OWNERS](SPEC-OPENCODE-SESSION-OWNERS.md) - bare-TUI support only
**Type:** Specification

> Superseded 2026-12-21. The target implementation is
> [SPEC-OPENCODE-SESSION-OWNERS](SPEC-OPENCODE-SESSION-OWNERS.md): detached
> per-session `opencode serve` owners, a native HTTP/SSE session router, and
> TUI attach. Socket abort/close escalation and prompt bridge code are
> deprecated and must not gain new features.

## 1. Purpose

Describe the implementation of the OpenCode agent-control-bridge plugin and the portal
three-layer stop path.

This specification implements
[REQ-OPENCODE-AGENT-CONTROL-BRIDGE](../requirements/REQ-OPENCODE-AGENT-CONTROL-BRIDGE.md).

The driver is the observed plain TUI topology:

- `opencode --session ses_...` runs as one OS process.
- The TUI and its worker share process memory.
- The worker exposes private RPC inside that process.
- There is no listening HTTP port for the portal to call.
- The portal currently has no reliable stop control for this process.

The agent control bridge plugin uses a local Unix socket owned by an OpenCode plugin. The portal
uses that socket for Layer 1 and Layer 2. The portal keeps Layer 3 independent
of OpenCode and the plugin.

## 2. Package Layout

Create the plugin package in WORKSPACE-VM beside the moderator package:

```text
WORKSPACE-VM/
  workspace/
    agent-control-bridge/
      package.json
      tsconfig.json
      tsconfig.build.json
      src/
        server.ts
        protocol.ts
        stop-path.ts
        stop-server.ts
        actions.ts
        process-kind.ts
      tests/
        protocol.test.ts
        server.test.ts
        stop-server.test.ts
        actions.test.ts
      scripts/
        test.sh
    scripts/
      install-agent-control-bridge
  docs/
    requirements/
      REQ-OPENCODE-AGENT-CONTROL-BRIDGE.md
    specifications/
      SPEC-OPENCODE-AGENT-CONTROL-BRIDGE.md
```

Plugin logic stays in WORKSPACE-VM. The portal contains only:

- the Unix socket client;
- layer selection and escalation;
- process discovery and validation;
- audit logging;
- live-sync UI state.

Portal files to add or update:

```text
projects/WORKSPACE-PORTAL/
  app/lib/oc/agent-control-bridge.ts
  app/lib/oc/agent-control-bridge-socket.ts
  app/lib/oc/agent-control-bridge-process.ts
  app/lib/oc/live-sync.ts
  app/lib/oc/proxy.ts
  app/api/oc/proxy/[source]/[db]/[[...path]]/route.ts
  tests/oc-agent-control-bridge.test.ts
  tests/oc-agent-control-bridge-socket.test.ts
  tests/oc-agent-control-bridge-process.test.ts
```

## 3. Plugin Entry Point

`workspace/agent-control-bridge/src/server.ts` exports:

```ts
export default {
  id: "workspace-agent-control-bridge",
  server: async (input: AgentControlInput): Promise<AgentControlHooks> => {
    const handle = await registerInstance(input);
    return {
      dispose: async () => {
        await handle.dispose();
      },
    };
  },
};
```

`AgentControlInput` is a structural subset of the OpenCode plugin input:

```ts
interface AgentControlInput {
  directory: string;
  client: AgentControlClient;
}

interface AgentControlClient {
  session: {
    abort(input: {
      path: { id: string };
      query: { directory: string };
    }): Promise<unknown>;
    status?(input: {
      query: { directory: string };
    }): Promise<{ data?: unknown }>;
  };
  instance: {
    dispose(input: {
      query: { directory: string };
    }): Promise<unknown>;
  };
}
```

The package uses the installed OpenCode plugin client as-is. The structural
interface exists so tests can supply a small host double and so OpenCode SDK
updates surface at type-check time.

The plugin has no `tui` entry. It installs no model hooks, no tool hooks, and no
message transforms.

## 4. Socket Endpoint

### 4.1 Path

The socket directory is:

```text
${XDG_RUNTIME_DIR}/workspace-agent-control-bridge/
```

when `XDG_RUNTIME_DIR` is non-empty. Otherwise it is:

```text
/tmp/workspace-agent-control-bridge-${uid}/
```

The endpoint path is:

```text
<socket-directory>/<pid>.sock
```

The plugin and portal SHALL share one path helper function in each package.
Tests SHALL pin both path branches with fixed environment values.

### 4.2 Permissions

On startup:

1. Read `process.getuid()`.
2. Reject missing UID or PID.
3. Create the directory with mode `0700` when absent.
4. Check the directory owner UID matches the process UID.
5. Reject a directory owned by another UID.
6. Remove an existing `<pid>.sock` only when it is a stale socket owned by the
   current UID.
7. Bind the Unix socket.
8. Set socket mode `0600`.

The plugin SHALL NOT bind over a live socket. A live socket check uses a short
`ping` connection. If it answers, startup fails without unlinking it.

### 4.3 Lifetime

The listener lives in process-global state. The global key is:

```ts
Symbol.for("workspace.opencode.agent-control-bridge")
```

The global state contains:

```ts
interface GlobalState {
  server: net.Server;
  endpoint: string;
  refs: number;
  instances: Map<string, RegisteredInstance>;
  exitHandler: () => void;
  disposePromise?: Promise<void>;
}

interface RegisteredInstance {
  directory: string;
  client: AgentControlClient;
}
```

One OpenCode process binds one listener. Each plugin instance registers its
resolved absolute directory and client, then increments `refs`.

On plugin `dispose`:

1. Find the registration owned by that plugin instance.
2. Delete only that registration.
3. Decrement `refs`.
4. When `refs` reaches zero, stop accepting connections, close active sockets,
   unlink the endpoint, remove the exit handler, and clear global state.
5. The operation SHALL be idempotent.

The process exit handler closes the listener and unlinks the endpoint. It SHALL
not block process exit.

A failed plugin startup closes any partially created listener, removes its
registration, and restores the previous refcount.

## 5. Protocol

### 5.1 Framing

Transport is `AF_UNIX`, `SOCK_STREAM`.

Each connection carries one UTF-8 JSON object terminated by `\n` in each
direction. The client ends its write side after sending the request. The server
ends its write side after the response.

Limits:

- maximum request bytes: 8192;
- maximum response bytes: 8192;
- per-connection request timeout: 2000 ms;
- one request per connection;
- no pipelining;
- no streaming after the response.

### 5.2 Request

```ts
type StopRequest =
  | {
      version: 1;
      id: string;
      op: "ping";
    }
  | {
      version: 1;
      id: string;
      op: "abort" | "close";
      sessionID: string;
      directory: string;
    };
```

Validation:

- `version` must equal `1`;
- `id` is a non-empty string of at most 128 characters;
- `op` is one of `ping`, `abort`, or `close`;
- extra fields are rejected;
- `sessionID` matches `^ses_[A-Za-z0-9]+$` for `abort` and `close`;
- `directory` is an absolute path for `abort` and `close`;
- a second JSON line or trailing non-whitespace content is rejected;
- oversized input returns `too_large` and closes the connection.

### 5.3 Response

```ts
interface StopResponse {
  version: 1;
  id: string;
  ok: boolean;
  pid: number;
  op: "ping" | "abort" | "close";
  stage: "ping" | "abort" | "close";
  reason?: StopErrorReason;
  message?: string;
  status?: unknown;
  processClosed?: boolean;
}

type StopErrorReason =
  | "invalid_request"
  | "unsupported_version"
  | "unknown_operation"
  | "not_registered"
  | "sdk_error"
  | "timeout"
  | "too_large";
```

The response always includes the actual responding PID. The client rejects a
response whose `id`, `version`, or `pid` differs from the expected values.

### 5.4 `ping`

`ping` requires no directory.

Successful response:

```json
{"version":1,"id":"req-1","ok":true,"pid":275842,"op":"ping","stage":"ping"}
```

`ping` proves that the socket belongs to the expected live process. It does not
prove that a directory or session is registered.

### 5.5 `abort`

`abort` flow:

1. Validate the request.
2. Resolve `directory` with `path.resolve`.
3. Look up the registered instance for that exact directory.
4. Return `not_registered` when no live instance owns the directory.
5. Call:

```ts
await instance.client.session.abort({
  path: { id: request.sessionID },
  query: { directory: instance.directory },
});
```

6. Optionally read status through `session.status` with a bounded wait.
7. Return `ok: true` when the abort call resolves without an API error.
8. Return `ok: false` with `reason: "sdk_error"` when the call rejects.
9. Return `ok: false` with `reason: "timeout"` when the bounded host call
   exceeds the request timeout.

The plugin SHALL NOT publish a synthetic cancel event, edit messages, or write
the database.

### 5.6 `close`

`close` flow:

1. Validate the request.
2. Resolve the registered instance.
3. Call `session.abort` for the target session and ignore a duplicate cancel
   error only after recording it in logs.
4. Call:

```ts
await instance.client.instance.dispose({
  query: { directory: instance.directory },
});
```

5. Determine process kind.
6. For a TUI process:
   - write and flush a successful response with `processClosed: true`;
   - schedule `process.kill(process.pid, "SIGHUP")` after a short delay;
   - the scheduled timer is unrefed.
7. For a non-TUI process:
   - do not signal the process;
   - return `ok: true` with `processClosed: false`.
8. Return `ok: false` with `reason: "sdk_error"` when disposal rejects.

OpenCode instance disposal performs normal cancellation cleanup and finalizes
the interrupted assistant message. The portal waits for the socket to close or
for the process to exit. When the process remains alive past the Layer 2 wait
budget, the portal escalates to Layer 3.

### 5.7 Process Kind

`process-kind.ts` classifies the running OpenCode process from command line
arguments:

- `tui`: no `serve` or `run` subcommand in the OpenCode CLI arguments;
- `serve`: `serve` subcommand present;
- `run`: `run` subcommand present;
- `unknown`: arguments do not match known forms.

Only `tui` receives the clean close signal. Unknown processes use instance
disposal and report `processClosed: false`.

## 6. Portal Socket Client

`app/lib/oc/agent-control-bridge-socket.ts` exports:

```ts
interface StopSocketTarget {
  pid: number;
  endpoint: string;
}

interface StopSocketResult {
  ok: boolean;
  pid: number;
  response?: StopResponse;
  reason?:
    | "missing_socket"
    | "connect_failed"
    | "timeout"
    | "invalid_response"
    | "protocol_error"
    | "plugin_error";
  durationMs: number;
}

function sendStopRequest(
  target: StopSocketTarget,
  request: StopRequest,
  timeoutMs: number,
): Promise<StopSocketResult>;
```

Rules:

- validate endpoint equals the expected endpoint for the target PID;
- use `net.createConnection(endpoint)`;
- enforce the timeout for connect, write, read, and close;
- reject response `pid` mismatches;
- reject response `id` mismatches;
- reject response `version` mismatches;
- reject non-JSON, multiline, empty, and oversized responses;
- close the socket on every exit path;
- never throw for expected transport failures.

Endpoint validation derives the expected path from the target PID with the same
runtime-dir rule as the plugin.

## 7. Portal Orchestration

`app/lib/oc/agent-control-bridge.ts` exports the coordinator used by the proxy route:

```ts
interface AgentControlInput {
  source: string;
  db: string;
  sessionID: string;
  directory: string;
  matched: MatchedOpenCodeProcess[];
  signalProcess?: (pid: number, signal: NodeJS.Signals) => boolean;
  sendSocket?: typeof sendStopRequest;
  readProcess?: ProcessProbe;
  wait?: WaitFn;
  audit?: StopAuditSink;
}

interface AgentControlResult {
  ok: boolean;
  layer: 1 | 2 | 3 | null;
  pids: number[];
  attempts: StopAttempt[];
  reason?: string;
}
```

### 7.1 Layer Flow

```text
for each matched process:
  Layer 1:
    send ping
    when reachable, send abort
    accept valid ok response

when Layer 1 succeeds:
  mark session idle
  write cancellation marker
  audit layer 1
  return ok

for each still-matched process:
  Layer 2:
    send close
    wait up to 3000 ms for exit or idle
    accept process exit or acknowledged close

when Layer 2 stops the target:
  mark session idle
  write cancellation marker
  audit layer 2
  return ok

Layer 3:
  for each remaining matched process:
    re-read process identity
    reject PID reuse or changed command line
    send SIGTERM
  wait up to 2000 ms for exit
  for each still-alive process:
    re-read process identity
    send SIGKILL
  wait up to 2000 ms for exit
  mark session idle
  write cancellation marker
  audit layer 3
  return ok when every target exited or received final signal
```

Layer 3 receives no socket call. It does not depend on plugin load, plugin
health, OpenCode server health, or OpenCode worker completion.

### 7.2 Layer 1 Details

- `ping` uses a 2000 ms timeout.
- `abort` uses a 2000 ms timeout.
- A response with `ok: true`, matching `id`, matching `pid`, and version `1`
  accepts Layer 1.
- A ping failure, abort transport failure, invalid response, timeout, or
  `ok: false` records the attempt and proceeds to Layer 2.
- Multiple matched PIDs are attempted in ascending PID order.
- A successful abort on one matching PID does not skip validation of other
  matched PIDs when the portal cannot prove the session is idle.

### 7.3 Layer 2 Details

- `close` uses a 2000 ms timeout.
- After an acknowledged `close`, the coordinator waits up to 3000 ms for:
  - process exit; or
  - target status idle from live-sync probing.
- A close response with `processClosed: true` still waits for actual process
  exit before declaring Layer 2 complete.
- A non-TUI response with `processClosed: false` proceeds to Layer 3 when the
  target remains busy.
- Layer 2 failure records all socket errors and timeout details, then proceeds.

### 7.4 Layer 3 Details

- Re-resolve the process before `SIGTERM`.
- Re-resolve again before `SIGKILL`.
- Identity includes PID, start time, command line, and `OPENCODE_DB`.
- Refuse signals when the PID equals the portal server PID.
- Refuse signals when the PID belongs to a portal-managed serve process.
- Treat `ESRCH` as stopped.
- Treat `EPERM` as failure and audit it.
- Wait between signals with polling at no more than 100 ms.
- Mark the turn cancelled and emit idle after every target stops or receives the
  final signal.

### 7.5 Escalation Triggers

The portal escalates when any of these occurs:

- socket endpoint missing;
- connection refused;
- socket timeout;
- invalid JSON or protocol message;
- wrong PID or request ID in response;
- plugin `ok: false`;
- plugin `close` acknowledges but the process lives past the wait;
- target remains busy after the layer.

### 7.6 Deduplication

A process-local map keyed by `source + db + sessionID` stores an in-flight stop
promise. Concurrent stop requests await the same promise. The map entry clears
when the promise settles.

### 7.7 Proxy Integration

The portal proxy intercepts abort requests for external matched processes and
keeps normal forwarding for portal-managed server sessions.

Intercept routes:

```text
POST /api/oc/proxy/:source/:db/session/:sessionID/abort
POST /api/oc/proxy/:source/:db/api/session/:sessionID/interrupt
```

The interceptor:

1. Parse source, db, session ID, and directory from the existing proxy context.
2. Find matched external OpenCode processes from the existing presence and
   process-scan state.
3. Use the normal upstream path when no external process matches and the
   session belongs to a portal-owned server.
4. Run the agent-control-bridge coordinator when external processes match.
5. Return body `true` with status 200 on success.
6. Return status 500 with a small JSON error when every layer fails.
7. Emit a synthetic `message.updated` or status event through each attached live
   stream so the stop control clears without waiting for the next poll.

The portal-owned serve PID is never passed to the agent-control-bridge coordinator.

## 8. Process Validation

Extend the existing process scan with a stable identity probe:

```ts
interface ProcessProbe {
  pid: number;
  uid: number;
  startTimeTicks: string;
  command: string;
  dbPath: string | null;
  isPortalServer: boolean;
  isPortalServe: boolean;
}
```

Read from `/proc/<pid>`:

- `stat` field 22 for start time;
- `cmdline` for executable and arguments;
- `environ` for `OPENCODE_DB`;
- effective UID.

Comparisons:

- session argument `-s <sessionID>` or `--session <sessionID>` when present;
- database path matching the requested database;
- OpenCode executable basename;
- same start time before and after network waits.

A probe failure after a signal attempt means the process exited. A changed start
time means PID reuse. A changed command line means the process is no longer the
matched target.

## 9. Live-Sync State

### 9.1 HMR Timer Reset

Current code keeps one module-global polling timer. Development hot reload can
retain an older timer closure after the module source changes.

Fix:

```ts
const LIVE_SYNC_REVISION = "oc-live-sync-2";
const globalState = globalThis as typeof globalThis & {
  __ocLiveSyncRevision?: string;
  __ocLiveSyncTimer?: ReturnType<typeof setInterval>;
  __ocLiveSyncStop?: () => void;
};
```

On module load:

1. Compare `globalState.__ocLiveSyncRevision` with `LIVE_SYNC_REVISION`.
2. When different, call `globalState.__ocLiveSyncStop?.()`.
3. Clear the existing timer.
4. Install the current module stop function.
5. Set the revision.
6. Start the current timer.

This forces a fresh timer closure after module reload.

### 9.2 Cancelled Turn Marker

Add process-local state:

```ts
interface TurnCancellation {
  sessionID: string;
  lastUserMessageID: string | null;
  cancelledAt: number;
}
```

Rules:

- On successful stop, record the session's last user message ID.
- `statusFromSnapshot` checks the marker before inferring busy from an
  incomplete assistant message.
- While the marker matches the current last user message, snapshot inference
  returns `idle`.
- A newer user message ID clears the marker.
- Marker state has a bounded lifetime and is pruned with existing session state.
- Explicit `busy` from `session.status` after a new turn overrides the marker.
- The marker stays in process-local UI recovery state. SQLite contains no marker rows.

### 9.3 Event Ordering

After stop success:

1. Emit `session.status` with `{ type: "idle" }` to each attached stream.
2. Mark the view conversation idle.
3. Record the cancellation marker.
4. Return success to the proxy caller.

This ordering prevents a poll response from racing ahead of the idle event.

## 10. Installation

`workspace/scripts/install-agent-control-bridge` follows
`workspace/scripts/install-moderator`:

Actions:

- `install`: build release, copy to a versioned release directory, point the
  active link at it, install the plugin discovery entry;
- `status`: print release path, entry path, target, and socket directory;
- `verify`: confirm the discovery entry resolves to the active release and
  imports the plugin identifier;
- `uninstall`: remove only agent-control-bridge links and active release pointers.

Installed layout:

```text
~/.config/opencode/plugins/.agent-control-bridge/releases/<release-id>/  release directory
~/.config/opencode/plugins/.agent-control-bridge/current                 active release link
~/.config/opencode/plugins/agent-control-bridge.js                       discovery entry link
```

The discovery entry resolves to the active release `server.js`. OpenCode
discovers it through normal `plugins/*.js` loading.

Installation does not restart running OpenCode processes. Existing processes
use Layer 3 until restarted. A new TUI or server process loads the plugin at
startup.

## 11. Security And Limits

- No TCP socket.
- No shell command execution.
- No root requirement.
- Socket directory mode `0700`, socket mode `0600`.
- Same UID check for the directory.
- Request and response size caps.
- Bounded timeouts for every network operation.
- Directory must be registered by a live instance.
- Session ID format validation.
- Absolute directory validation.
- Response identity checks for PID, ID, and protocol version.
- PID identity recheck before every signal.
- Portal server PID and portal serve PIDs are excluded.
- No prompt or message content in audit logs.
- Layer 3 makes no call to the plugin or OpenCode.

## 12. Test Plan

### 12.1 Plugin Unit Tests

- socket path with `XDG_RUNTIME_DIR` set;
- socket path with `XDG_RUNTIME_DIR` unset;
- invalid UID or PID is rejected;
- directory mode and socket mode;
- stale socket removal;
- live socket refusal;
- request schema accepts valid ping, abort, and close;
- request schema rejects bad version, bad op, extra fields, missing IDs,
  relative directories, invalid session IDs, oversized input, and multiple
  lines;
- response schema identity checks;
- `abort` calls `session.abort` with exact session and directory;
- `abort` reports SDK errors and timeouts;
- `abort` rejects unregistered directories;
- `close` aborts, disposes instance, reports process kind, and schedules only
  the TUI signal;
- plugin dispose unregisters one instance;
- refcount zero closes the listener and unlinks the socket;
- multiple registrations share one listener;
- restart after final dispose rebinds the same endpoint;
- concurrent requests do not block one another.

### 12.2 Portal Socket Tests

- missing socket result;
- connection failure;
- timeout;
- response PID mismatch;
- response ID mismatch;
- malformed JSON;
- multiline response;
- oversized response;
- endpoint outside the expected pid path is rejected;
- valid ping, abort, and close responses.

### 12.3 Portal Orchestrator Tests

- Layer 1 valid abort stops and audits Layer 1;
- Layer 1 ping failure escalates to Layer 2;
- Layer 1 non-ok response escalates to Layer 2;
- Layer 2 close exit stops and audits Layer 2;
- Layer 2 ack without exit escalates to Layer 3;
- missing plugin goes directly to Layer 3;
- Layer 3 sends SIGTERM then SIGKILL;
- Layer 3 treats ESRCH as stopped;
- Layer 3 rejects PID reuse;
- Layer 3 refuses the portal PID;
- concurrent stop requests share one promise;
- every layer failure returns `ok: false`;
- audit entries have no prompts or message content.

### 12.4 Proxy And Live-Sync Tests

- external abort route intercepts and returns JSON `true`;
- portal-owned session still forwards to upstream;
- stop success emits idle before response;
- incomplete assistant snapshot stays idle while cancellation marker matches;
- newer user message clears cancellation marker;
- explicit busy for a newer turn beats the marker;
- timer reset clears the old timer when the revision changes;
- timer reset starts one current timer;
- stop control returns to inactive submit state after idle.

### 12.5 Live Tests

1. Start a TUI with the plugin installed. Confirm socket `<pid>.sock` exists.
2. Start a long session. Confirm the portal stop control appears.
3. Click stop. Confirm Layer 1 audit entry, TUI cancel, and idle UI.
4. Force a Layer 1 failure with the plugin test switch. Confirm Layer 2 closes
   the TUI cleanly.
5. Start an OpenCode process before plugin install, or remove the socket.
   Confirm Layer 3 terminates the process and the UI returns to idle.
6. Confirm the portal server PID is unchanged and still healthy.
7. Confirm no unrelated `opencode` process is signaled.

## 13. Rollout

1. Land docs and plugin tests first.
2. Build and install the plugin entry.
3. Land portal socket client, process probe, and coordinator with tests.
4. Land proxy interception and live-sync state changes.
5. Restart the portal dev server to clear old HMR closures.
6. Restart an OpenCode TUI to load the plugin.
7. Validate Layer 1 on the new TUI.
8. Validate Layer 3 on the existing older TUI.
9. Run all targeted and full repository checks.

## 14. Resolved Decisions

- Plugin source lives in WORKSPACE-VM at `workspace/agent-control-bridge/`.
- Portal contains no OpenCode plugin code.
- One Unix socket per OpenCode process.
- Protocol is newline-delimited JSON with one request per connection.
- Layer 1 uses OpenCode internal `session.abort`.
- Layer 2 uses instance disposal and TUI clean shutdown.
- Layer 3 uses portal direct signals and never depends on OpenCode.
- Portal immediate idle and cancellation markers prevent stale busy state.
- Existing OpenCode processes require Layer 3 until restart.

## 15. Prompt Bridge

The same plugin and Unix socket carry pending permission and question prompts.
No second plugin or socket is installed.

### 15.1 Plugin State

`prompt-state.ts` stores pending permissions and questions by directory, session
ID, and request ID. The plugin observes:

- `permission.asked` and `permission.replied`;
- `question.asked`, `question.replied`, and `question.rejected`.

The plugin also reads the current process prompt lists when a list request
arrives so prompts created before the plugin loaded are visible. Event and API
shapes from v1 and v2 are normalized into the current web UI shape.

Entries are removed after reply, reject, session abort, plugin dispose, and
process exit. A reply or reject calls that process's OpenCode client and returns
the client result over the socket.

The protocol adds validated operations for prompt list, process-wide prompt
list, permission reply, and question reply or reject. Existing abort, close, and
ping operations remain unchanged. Request and response size limits and timeouts
still apply.

Detached serve processes without a session argument are matched by database and
working directory. The v1 plugin client lacks question methods, so question
reply and reject use its raw transport when necessary.

### 15.2 Portal List Merge

The portal intercepts:

- `GET /permission`;
- `GET /question`;
- active v2 list routes.

It reads the local upstream response and the owning external process prompt
list, then merges entries by request ID. Portal-owned sessions keep the upstream
response unchanged.

### 15.3 Portal Reply Routing

The portal intercepts:

- `POST /session/:sessionID/permissions/:permissionID`;
- `POST /question/:requestID/reply`;
- `POST /question/:requestID/reject`;
- active v2 equivalents.

For an external-owned session, the request goes through the process socket.
Otherwise the normal upstream route handles it. An `UNDETERMINED` moderator
permission stays visible as a native prompt and waits for the user.

### 15.4 Live Sync

Live sync polls pending prompts from each matched external process. It diffs
permission and question request state and injects synthetic:

- `permission.asked` and `permission.replied`;
- `question.asked`, `question.replied`, and `question.rejected`.

Already-pending prompts emit initial events on the first poll. Prompt sync stays
active while native-message suppression is enabled. Resolved prompts and
prompts from a vanished process are cleared.

### 15.5 Tests And Live Verification

Tests cover plugin tracking and reply dispatch, normalized v1 and v2 shapes,
list merging, reply and reject routing, synthetic prompt diffs, initial
hydration, prompt removal, and an `UNDETERMINED` moderation prompt reaching the
proxied UI.

Live verification uses a detached session:

1. Trigger a permission prompt.
2. Open that conversation in the portal.
3. Confirm the native prompt appears.
4. Approve once.
5. Confirm the external run resumes and the prompt clears.
