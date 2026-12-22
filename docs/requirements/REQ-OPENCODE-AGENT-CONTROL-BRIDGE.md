# REQ-OPENCODE-AGENT-CONTROL-BRIDGE: OpenCode Agent Control Bridge

**Document ID:** WS-REQ-OPENCODE-AGENT-CONTROL-BRIDGE-v1.0
**Date:** 2026-12-19
**Status:** Superseded by [REQ-OPENCODE-SESSION-OWNERS](REQ-OPENCODE-SESSION-OWNERS.md) - retained only for bare TUIs without a session owner
**Type:** Requirements

> Superseded 2026-12-21. Normal OpenCode sessions use detached per-session
> owners and the native HTTP/SSE session router. This bridge is not part of the
> target path. Do not extend it.

## 1. Purpose

Define an agent control bridge for OpenCode sessions: abort, clean close,
permission and question replies, and the prompt bridge, over one local socket.

The switch SHALL stop an active OpenCode run from the WORKSPACE-PORTAL
conversation UI, even when the OpenCode client is a plain TUI process with no
listening HTTP port.

The switch SHALL use three ordered layers:

1. An OpenCode server plugin that cancels the target session through OpenCode
   internal APIs.
2. The same plugin, which closes OpenCode cleanly when direct cancellation
   does not stop the run.
3. The portal itself, which terminates the matched OpenCode process directly
   without depending on OpenCode or its plugin.

Layer 3 SHALL remain available when the plugin is missing, unreachable, broken,
timed out, or unable to stop the run.

## 2. Scope

### In scope

- A first-party OpenCode plugin package at `workspace/agent-control-bridge/` in
  WORKSPACE-VM.
- A per-process Unix domain socket owned by the plugin.
- Session cancel and clean close operations delivered over that socket.
- One listener per OpenCode process, shared across OpenCode plugin instances.
- Portal-side discovery, validation, escalation, and audit logging.
- Interception of OpenCode session abort requests in the portal proxy.
- Immediate idle state for the portal UI and protection against stale busy
  state after a terminated turn.
- Unit, integration, and live process tests.

### Out of scope

- All OpenCode plugin logic living outside WORKSPACE-VM.
- A TCP listener.
- Root access or privilege escalation.
- Direct writes to the OpenCode SQLite database.
- Replacing OpenCode cancellation semantics with database edits.
- Remote VM process control beyond the host process contract.
- Unrelated OpenCode session management.
- A general-purpose remote command channel.

## 3. Terms

- **Plugin**: the `workspace/agent-control-bridge` OpenCode server plugin.
- **Socket endpoint**: the Unix domain socket bound by one OpenCode process.
- **Process instance**: one OpenCode server plugin context for one working
  directory.
- **Matched process**: an OpenCode process attributed to the target session by
  the portal process scan.
- **Layer 1**: plugin direct cancellation through OpenCode internal APIs.
- **Layer 2**: plugin clean close.
- **Layer 3**: portal direct process termination.
- **Cancellation marker**: portal state that identifies a cancelled turn so an
  incomplete assistant message is not reported as busy.
- **Stop event**: one validated protocol request sent to a socket endpoint.

## 4. Functional Requirements

### 4.1 Ownership And Loading

1. All OpenCode plugin source logic SHALL live in WORKSPACE-VM.
2. The plugin package SHALL live at `workspace/agent-control-bridge/`.
3. The plugin SHALL expose one OpenCode server plugin entry point.
4. The plugin SHALL load for every OpenCode CLI process that loads global
   plugins, including TUI and headless server processes.
5. Installation SHALL place one discoverable plugin entry under the OpenCode
   config plugin directory.
6. The installed entry SHALL be a built release. Installation SHALL NOT require
   a mutable source tree at runtime.
7. The plugin SHALL declare a stable plugin identifier.
8. Plugin load failure SHALL NOT prevent OpenCode from running.
9. Plugin load failure SHALL be observable in OpenCode logs.
10. Portal cancellation SHALL continue through Layer 3 when the plugin is absent.

### 4.2 Socket Endpoint

11. The plugin SHALL listen on a Unix domain socket. It SHALL NOT listen on TCP.
12. The socket path SHALL be unique per OpenCode process and include the PID.
13. The socket directory SHALL be:
    - `$XDG_RUNTIME_DIR/workspace-agent-control-bridge/` when `XDG_RUNTIME_DIR` is set;
    - `/tmp/workspace-agent-control-bridge-<uid>/` when `XDG_RUNTIME_DIR` is unset.
14. The socket file SHALL be `<socket-dir>/<pid>.sock`.
15. The socket directory SHALL be owned by the current user with mode `0700`.
16. The socket file SHALL be owned by the current user with mode `0600`.
17. The plugin SHALL create the socket directory only for the current UID.
18. The plugin SHALL remove stale `<pid>.sock` files it owns before binding.
19. The plugin SHALL refuse to bind over a live socket.
20. The plugin SHALL unlink its socket on final process-global dispose and on
    normal process exit.

### 4.3 Protocol

21. The protocol SHALL be newline-delimited UTF-8 JSON over one connection per
    request.
22. The client SHALL send one request line and close its write side.
23. The server SHALL send one response line and close the connection.
24. Requests SHALL contain:
    - `version`: protocol version `1`;
    - `id`: non-empty request identifier, at most 128 characters;
    - `op`: `ping`, `abort`, or `close`;
    - `sessionID` and `directory` for `abort` and `close`.
25. Responses SHALL contain:
    - `version`: `1`;
    - `id`: the request identifier;
    - `ok`: boolean;
    - `pid`: responding process ID;
    - `op`: requested operation;
    - `stage`: `ping`, `abort`, or `close`;
    - optional `reason`, `message`, `status`, and `processClosed`.
26. Error codes SHALL distinguish at least:
    - `invalid_request`
    - `unsupported_version`
    - `unknown_operation`
    - `not_registered`
    - `sdk_error`
    - `timeout`
    - `too_large`
27. The plugin SHALL cap one request at 8192 bytes.
28. The plugin SHALL reject malformed JSON, extra request lines, missing fields,
    invalid IDs, invalid session IDs, relative directories, and oversized input.
29. The plugin SHALL validate session identifiers against `ses_[A-Za-z0-9]+`.
30. The plugin SHALL validate directory text as an absolute path.
31. `abort` and `close` SHALL require a directory registered by a live plugin
    instance in the same process.
32. The plugin SHALL apply a per-connection timeout. The default SHALL be 2000
    milliseconds.

### 4.4 Direct Cancellation

33. `abort` SHALL cancel only the requested session.
34. `abort` SHALL call the OpenCode internal session abort API through the
    plugin host client.
35. `abort` SHALL use the same cancellation path as the OpenCode TUI stop
    control.
36. `abort` SHALL pass the target session ID and directory.
37. `abort` SHALL NOT modify the OpenCode database directly.
38. `abort` SHALL be idempotent.
39. `abort` SHALL return `ok: true` only after the internal cancellation call
    completes without an API error.
40. `abort` SHALL NOT report success when the host client rejects the call.
41. `abort` SHALL include the target session status when the host client can
    read it without adding a second unbounded wait.
42. `abort` SHALL leave portal Layer 2 available when the internal call fails or
    reports an error.

### 4.5 Graceful Close

43. `close` SHALL provide a clean stop path for cases where direct
    cancellation fails or does not take effect.
44. `close` SHALL first attempt the same direct cancellation operation for the
    target session.
45. `close` SHALL then dispose the matching OpenCode instance through the plugin
    host client.
46. Instance disposal SHALL let OpenCode run its normal cancellation cleanup and
    finalize interrupted messages.
47. `close` SHALL NOT write to SQLite directly.
48. For a TUI process, `close` SHALL request clean TUI shutdown through the
    OpenCode process signal path after the response is queued.
49. For a non-TUI process, `close` SHALL NOT signal its own process. It SHALL
    report `processClosed: false` after instance disposal.
50. `close` SHALL report whether the process is expected to close.

### 4.6 Process-Shared Listener

51. One OpenCode process SHALL expose at most one socket listener.
52. Multiple OpenCode plugin instances in the same process SHALL share that
    listener.
53. The shared state SHALL track every registered directory and host client.
54. The shared state SHALL keep a reference count for live plugin instances.
55. Refcount zero SHALL stop accepting new connections, close the listener, and
    unlink the socket.
56. A later plugin instance in the same live process SHALL start or reuse the
    listener safely.
57. The plugin SHALL handle concurrent requests without blocking the OpenCode
    event loop.
58. The plugin `dispose` hook SHALL release only its own registration and
    reference.
59. The plugin SHALL unregister process exit handlers it installed.

### 4.7 Portal Three-Layer Escalation

60. The portal SHALL intercept OpenCode abort requests for external matched
    processes.
61. The portal SHALL keep normal upstream forwarding for portal-owned sessions.
62. The portal SHALL resolve and validate matched external processes before
    any operation.
63. Layer 1 SHALL send a `ping` request when practical, then `abort`.
64. Layer 1 SHALL succeed only for a valid response with matching protocol
    version, request ID, PID, and `ok: true`.
65. Layer 2 SHALL run when Layer 1 has no reachable socket, times out, errors,
    rejects the request, or reports a failed abort.
66. Layer 2 SHALL send `close` to each matching socket endpoint in order.
67. Layer 2 SHALL succeed when the plugin acknowledges clean handling and the
    process exits or the target session becomes idle within the wait budget.
68. Layer 3 SHALL run when Layers 1 and 2 do not stop the process or session.
69. Layer 3 SHALL send `SIGTERM` directly to the matched process.
70. Layer 3 SHALL wait for process exit.
71. Layer 3 SHALL send `SIGKILL` when the process remains alive after the wait.
72. Layer 3 SHALL NOT use the plugin socket and SHALL NOT require OpenCode code
    to respond.
73. Layer 3 SHALL NOT signal the portal server process.
74. Layer 3 SHALL NOT signal unrelated processes.
75. The portal SHALL deduplicate concurrent stop requests for the same session.
76. The portal SHALL return an OpenCode-compatible JSON boolean `true` after a
    successful layer, and an error response when no layer can stop the target.
77. Default portal budgets SHALL be:
    - socket request timeout: 2000 milliseconds;
    - clean close wait: 3000 milliseconds;
    - SIGTERM wait: 2000 milliseconds;
    - final termination: `SIGKILL`.

### 4.8 Process Validation

78. The portal SHALL verify the target process is an OpenCode process.
79. The portal SHALL verify the target process uses the requested database.
80. The portal SHALL verify the target process matches the requested session
    when session arguments are available.
81. The portal SHALL record and recheck process start time, command line, and
    database before a direct signal.
82. A PID identity mismatch SHALL abort the stop attempt.
83. The portal SHALL ignore its own server PID and any portal-managed serve PID
    when selecting external processes.
84. The portal SHALL treat an already exited process as stopped.

### 4.9 UI State And Live Sync

85. The portal SHALL show the stop control while the session is busy.
86. The portal SHALL emit an immediate idle status after a stop request
    succeeds.
87. The portal SHALL prevent a live-sync poll from restoring busy after a
    cancelled turn while that turn remains the last turn.
88. The portal SHALL clear the cancellation marker when a newer user message
    appears.
89. The portal SHALL make the live-sync polling timer reload-safe across
    development module reloads.
90. A module reload SHALL replace an older timer closure with the current
    implementation.
91. After all stop layers, the portal stop control SHALL return to the inactive
    submit state if the run stopped.

### 4.10 Audit And Observability

92. The portal SHALL log each stop attempt with:
    - timestamp;
    - source;
    - database;
    - session ID;
    - directory;
    - matched PIDs;
    - attempted layers;
    - final layer;
    - result;
    - reason;
    - duration.
93. Audit logs SHALL NOT contain credentials, prompts, or message text.
94. The plugin SHALL log startup, socket bind, socket close, cancel result, and
    clean close result.
95. The portal SHALL expose enough result detail in error logs to diagnose
    plugin absence, socket errors, timeouts, and signal errors.
96. Layer 3 SHALL work when plugin logs are unavailable.

### 4.11 Installation And Configuration

97. The plugin package SHALL follow the existing `workspace/moderator/` package
    conventions:
    - `package.json`;
    - `tsconfig.json`;
    - `src/`;
    - `tests/`;
    - build output under `dist/`.
98. The plugin SHALL be buildable with the WORKSPACE-VM Node toolchain.
99. The installer SHALL publish a release under the OpenCode config plugin
    directory.
100. The installer SHALL verify the installed entry resolves to the active
     release.
101. The installer SHALL support status, verify, and uninstall actions.
102. Installation SHALL NOT require a portal restart.
103. Restarting an OpenCode CLI process SHALL load the installed plugin.
104. Existing OpenCode processes started before installation SHALL remain on
     Layer 3 until restarted.
105. The documentation SHALL state that restart requirement.

### 4.12 Prompt Bridge

113. The same plugin and Unix socket SHALL expose pending permission and
     question prompt operations. A second prompt plugin and a second socket
     SHALL NOT be installed.
114. The plugin SHALL observe `permission.asked`, `permission.replied`,
     `question.asked`, `question.replied`, and `question.rejected` events.
115. The plugin SHALL store pending prompts by directory, session ID, and
     request ID.
116. The plugin SHALL expose a socket operation that lists pending prompts for
     a session and directory.
117. The plugin SHALL expose socket operations to reply to a permission and to
     reply to or reject a question through that process's OpenCode client.
118. The plugin SHALL normalize v1 and v2 prompt shapes to the shape rendered by
     the current OpenCode web UI.
119. The plugin SHALL remove prompts when they are replied to, rejected,
     aborted, disposed, or lost with process exit.
120. The portal proxy SHALL intercept bootstrap permission and question list
     routes and merge prompts from the owning external process into the local
     response.
121. The portal proxy SHALL route permission replies and question replies or
     rejects for external-owned sessions through that process socket.
122. The portal proxy SHALL keep normal upstream forwarding when no external
     process owns the session.
123. The portal SHALL NOT auto-answer `UNDETERMINED` moderator permissions. It
     SHALL show the native prompt and wait for the user.
124. Live sync SHALL poll pending prompts from the external plugin, diff request
     state, and inject synthetic `permission.asked`, `permission.replied`,
     `question.asked`, `question.replied`, and `question.rejected` events.
125. Live sync SHALL emit initial events for prompts that are already pending
     and SHALL keep prompt sync active while native-message suppression is on.
126. Live sync SHALL clear prompts when the external process resolves them or
     disappears.

## 5. Non-Functional Requirements

106. The plugin and portal client SHALL run as the current user without root.
107. The socket protocol SHALL be bounded in request size, response size, and
     duration.
108. A missing or broken plugin SHALL NOT block portal request handling beyond
     the configured timeout.
109. Layer 3 SHALL remain independent of plugin availability and OpenCode
     health.
110. The design SHALL support human intervention and emergency stop controls
     for AI management and oversight obligations, including NIST AI RMF,
     ISO/IEC 42001, and EU AI Act human oversight controls.
111. All production source files SHALL stay within repository length limits.
112. Documentation files SHALL follow WORKSPACE-VM document status and index
     conventions.

## 6. Evidence

Required evidence before this requirement becomes Active:

- Plugin unit tests for protocol validation, cancellation, close, shared
  listeners, and cleanup.
- Portal tests for each escalation layer, identity checks, deduplication,
  immediate idle state, and cancellation markers.
- Proxy tests for external interception and portal-owned forwarding.
- A live test with a plugin-enabled TUI process.
- A live test with a no-plugin OpenCode process using Layer 3.
- Verification that an older OpenCode process without the plugin still stops
  through the portal.
- Verification that the UI stop control appears while busy and clears after
  stop.
- Verification that the full WORKSPACE-VM and portal test suites pass.

## 7. Acceptance

The requirement is accepted when:

1. A portal stop click cancels a plugin-enabled remote TUI session through
   Layer 1.
2. A forced Layer 1 failure reaches Layer 2 and closes OpenCode cleanly.
3. A missing or failing plugin reaches Layer 3 and terminates the matched
   process directly.
4. No layer signals the portal server or an unrelated process.
5. The portal UI returns to the inactive state after cancellation.
6. Audit logs identify the final layer and outcome.
7. A process started before plugin installation stops through Layer 3.
8. New OpenCode CLI processes load the plugin through the normal config plugin
   discovery path.
9. All required tests and documentation checks pass.

## 8. Migration And Compatibility

- Existing OpenCode configurations continue to load other plugins.
- The agent-control-bridge plugin is additive and does not change model routing,
  moderation, or session persistence.
- Plain TUI sessions with no HTTP port are supported.
- TUI sessions started with an external server port remain supported.
- Portal-owned OpenCode servers keep normal abort forwarding.
- Existing sessions that predate plugin installation use Layer 3.
- Restarting the TUI is sufficient to enable Layers 1 and 2.
