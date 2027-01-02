# SPEC-OPENCODE-SESSION-OWNERS: Per-Session Agent Owners and Session Router

**Document ID:** WS-SPEC-OPENCODE-SESSION-OWNERS-v1.0
**Date:** 2026-12-21
**Status:** Draft
**Requirements:** [REQ-OPENCODE-SESSION-OWNERS](../requirements/REQ-OPENCODE-SESSION-OWNERS.md)
**Related:** [SPEC-OPENCODE-AGENT-CONTROL-BRIDGE](SPEC-OPENCODE-AGENT-CONTROL-BRIDGE.md) (superseded),
WORKSPACE-PORTAL `docs/specs/SPEC-OC-SESSION-ROUTER.md`

---

## 1. Overview

Replace process-local TUI servers and bridge-mediated session control with a
per-session owner layout:

```text
TUI clients ─┐
             ├─► session router (loopback HTTP + SSE) ─┬─► owner(session A) opencode serve
Portal views ┘                                         ├─► owner(session B) opencode serve
                                                       └─► control serve(db) for stateless routes
```

Each session owner is a detached `opencode serve` process. The router is the
only exposed endpoint. It routes session-scoped requests to the owning process
and merges owner event streams.

Native OpenCode transport is HTTP + SSE. There is no gRPC dependency.

---

## 2. Components

### 2.1 Router Daemon

One router daemon runs per OpenCode database (`OPENCODE_DB`) for the current
user and source. It is detached and survives TUI and portal exits.

Responsibilities:

- own the per-session owner map and lifecycle;
- hold per-session startup locks;
- route session traffic to owners;
- maintain one control serve per DB for stateless endpoints;
- aggregate status, pending prompts, and session creation;
- merge `/global/event` and `/event` SSE streams;
- expose an internal control endpoint for portal presence/control;
- reap idle owners under policy;
- write a small discovery registry.

### 2.2 Owner Process

An owner is one `opencode serve --hostname 127.0.0.1 --port <free>` process
started in its own process group/session.

- Environment: `OPENCODE_DB=<db>`, normal child environment. Every router
  launcher SHALL set `WORKSPACE_ROOT`: the checkout root on the host, the
  install root in a VM. The router SHALL refuse to start unless it is set to
  the absolute path of a directory, because owner plugins depend on it.
- Working directory: session directory when known.
- Bound to loopback only.
- Owned by the router process; the router holds the child handle and PID.
- Detached from the router? No. The router outlives clients; if the router
  exits, owners SHALL be stopped by the next router startup cleanup or remain
  discoverable by registry and re-adopted. Preferred: router starts owners with
  `detached: true` and tracks them across router restarts through the registry.
- Closing any client NEVER stops an owner.

### 2.3 Control Serve

One `opencode serve` per DB handles stateless routes outside session scope:
config, models, providers, agents, commands, files, projects, and session
list/history reads. The control server owns no agent sessions. Session-scoped
routes MUST NOT be sent to it.

### 2.4 Clients

- TUI: `opencode attach <routerUrl> --dir <dir> ...`.
- Portal iframe/API: portal proxy forwards to `<routerUrl>`.
- Multiple clients for one session connect to the same router and therefore
  the same owner event bus.

### 2.5 Shared Policy

`workspace/config/opencode/policy.json` holds the settings that must not depend
on who started the router. `workspace/scripts/oc-policy.mjs` reads and applies it.

| Field | Meaning |
| --- | --- |
| `subagents.enabled` | Whether agents may start subagents (default `false`) |
| `subagents.maxDepth` | Nesting limit when subagents are enabled |
| `webSearch` | Sets `OPENCODE_ENABLE_EXA` |
| `bashTimeoutMs` | Default shell timeout |
| `agentColors` | Agent name to color |

- The router reads the file at every server start, from `--policy <file>` or
  `$WORKSPACE_ROOT`. The OpenCode 2 router uses `$WORKSPACE_ROOT` only.
- Policy keys replace the same keys in an inherited `OPENCODE_CONFIG_CONTENT`.
  Other keys, such as the context limits of a session, are kept.
- After the health check the router reads the live agent list, because project
  config can add rules. If an agent can start subagents against the policy, the
  server is stopped and the request fails. OpenCode 2 reports open defaults until
  its config is loaded, so its router polls until the policy is in force.
- Each server records a hash of its policy. An outdated control server is
  replaced at its next use, an outdated idle owner at its next prompt.
- `oc` and `oc2` apply the same policy to commands that bypass the router.

The policy is not a security boundary: an agent with a shell can start
`opencode` directly.

### 2.6 Context Size Per Session

OpenCode reads `limit.context` only when it starts. `--set-ctx` therefore restarts
the server of one session:

1. The wrapper checks the size and the model, then ensures the router.
2. `workspace/scripts/oc-set-context.mjs` finds the session: `--session`, or the
   latest one for `--continue`. Otherwise it creates one. A session for `oc <task>`
   gets the permission rules that `opencode run` sets.
3. It sends `POST /__oc/context` (`/__oc2/context` for OpenCode 2) with `session`,
   `directory`, `provider`, `model`, `context` and `output`.
4. The router stops the session's idle server, saves the limit in
   `<db>.contexts.json` and starts a server with it. It answers 409 when the
   session is busy, and 404 when it does not exist.
5. The wrapper opens the session with `--session <sid>`.

- `x-oc-context` on a session create request carries the same limit, so that the
  first server of a new session starts with it.
- The router adds the saved limit at every start of that session's server.
  Deleting the session removes it. A second request with the same limit restarts
  nothing. A failed start restores the previous limit.
- The OpenCode 1 file is in the runtime directory, which a host reboot clears.
- `--persist` also writes the size to the config file, after the session changed.
  It is the default for servers that start later.
- `--fork`, `--attach` and `--server` are rejected, because the session to change
  is not known or not on this router. A fork does not inherit the limit.
- The control server keeps the default limits. A client that shows context usage
  from the model list may therefore show it against the default size.

---

## 3. Registries

### 3.1 Runtime Directory

Runtime files live in:

```text
$XDG_RUNTIME_DIR/workspace-oc-router/
```

otherwise use:

```text
/tmp/workspace-oc-router-<uid>/
```

Directory mode `0700`, files mode `0600`.

### 3.2 Files

| File | Content |
| --- | --- |
| `routers.json` | Map `source:db -> { pid, port, startedAt, cwd }` |
| `<db>.owners.json` | `owners` (map `sessionID -> { pid, port, directory, startedAt }`), `control`, and `starting` (servers that are starting or stopping) |
| `<db>.contexts.json` | Map `sessionID -> OpenCode config with the session's context limits` |
| `<db>.requests.json` | Optional prompt requestID to owner map for crash recovery |

All writes are atomic (temp file + rename).

The router startup lock is a Linux abstract socket. The kernel allows
one holder and frees it when that process dies. All databases share it because
they share `routers.json`. Owner starts need no lock: only the router starts
owners, and parallel requests for a session share one start.

An entry is deleted only when its process is gone or its PID runs another
command. A live process gets 15 seconds to answer its health check. After that
the request fails with the PID, and the process is kept.

A server counts as stuck after `OC_ROUTER_STUCK_MS` (3 minutes) without any
answer. The router checks every server every 10 seconds, so one answer between
requests ends the silence. The next request that finds a stuck server stops it
(SIGTERM, then SIGKILL) and starts a new one. A router that does not answer is
never replaced automatically.

A new router takes over the saved owners and control server, and stops the ones
listed in `starting`. `stop` also ends the servers of a crashed router. The rules
are in `workspace/scripts/oc-process.mjs`, which OpenCode 2 shares.

### 3.3 Discovery

`oc-session-router ensure --db <db>`:

1. Acquire the router startup lock.
2. Read `routers.json`.
3. If the entry's process is alive, wait for `GET /global/health`. Fail when it
   does not answer in time.
4. Otherwise allocate a free port, spawn detached router daemon, write entry,
   wait for health. A slow router is found again and not started twice.
5. Release lock and print router URL.

Both the shell wrapper and portal call this helper. On a VM source the helper
runs inside the VM via `podman exec`.

---

## 4. Router HTTP API

The router presents the OpenCode HTTP API surface on one loopback port.

### 4.1 Session Extraction

Resolve owner from path and query/body:

- `/session/{id}` and `/session/{id}/*` -> `id`
- `/api/session/{id}` and `/api/session/{id}/*` -> `id`
- `/session/{id}/message`, `/session/{id}/prompt_async`,
  `/session/{id}/abort`, `/api/session/{id}/interrupt` -> `id`
- `/session/{id}/permissions/{requestID}` -> `id`
- `/api/session/{id}/permission/{requestID}/reply` -> `id`
- `/api/session/{id}/question/{requestID}/reply|reject` -> `id`
- `/permission/{requestID}/reply` -> lookup `requestID -> owner`
- `/question/{requestID}/reply|reject` -> lookup `requestID -> owner`

If no owner exists for a session that can start work, router requests owner
startup before forwarding.

When a server is slow, still starting, or failed to start, the router answers
`503` with `Retry-After` and a JSON `reason`. A request waits at most
`OC_ROUTER_START_WAIT_MS` (20 seconds) for a start. The start then continues for
the next request. Failed starts for one session are spaced out, from 1 second up
to 30 seconds.

### 4.2 Routing Table

| Route group | Target |
| --- | --- |
| Session paths above | Session owner |
| `POST /session`, v2 session create | Control serve; then start owner for returned session ID |
| `GET /session`, session history | Control serve (DB read) |
| `/session/status` | Merge `status` maps from control serve and all live owners |
| `GET /permission`, `GET /question`, v2 list routes | Merge lists from all live owners |
| `/global/event`, `/event` | Merged SSE fanout (section 5) |
| Other endpoints | Control serve |

Aggregate responses deduplicate by request/session ID; an ID present in an owner
overrides a control entry.

### 4.3 Internal Endpoint

`GET /__oc/owners` returns:

```json
{
  "db": "shard.db",
  "routerPid": 1234,
  "controlPid": 1235,
  "controlPort": 1236,
  "canRestart": true,
  "clients": 1,
  "owners": [
    { "sessionID": "ses_...", "pid": 1300, "port": 1400, "directory": "/repo", "status": "idle", "clients": 1 }
  ]
}
```

It is loopback-only and used by portal presence/process control. Clients do not
depend on it.

`POST /__oc/restart?session=<sid>` restarts the server of one idle session. It
answers 200 when the new server is ready, or when the session had no server. It
answers 409 when the session is busy. Callers check `canRestart` first, because
older routers pass unknown requests on to OpenCode.

`POST /__oc/todo-times?session=<sid>&directory=<dir>` saves elapsed times of
todos. The body is `{ "changes": [{ "position", "before", "after" }] }`.

- The router answers 400 when `before` and `after` differ in more than the time.
- It updates a row of the `todo` table only while the content equals `before`.
  A newer list from the agent therefore wins.
- It sends `todo.updated` to all clients when a row changed, and answers
  `{ "saved": <rows> }`.

Only owner servers get `OC_ROUTER_REGISTRY` and `OC_ROUTER_SESSION`, which the
todo timer needs to find this endpoint. The control server does not get them, so
no minute is counted twice.

When `OPENCODE_SERVER_PASSWORD` is set, the router sends it with its own checks.
Merged lists, session creation and replies carry only the credentials of the
client, so a client never gains the router's access.

---

## 5. Event Fanout

### 5.1 Upstream Streams

- Router keeps one upstream `GET /global/event` SSE connection per live owner.
- Router keeps one upstream `GET /event` connection to the control serve for
  global/config events.
- Reconnect with bounded backoff when an upstream drops; a dead owner stream is
  removed and its session status becomes stale/absent.

### 5.2 Downstream Streams

- Each client `GET /global/event` and `GET /event` receives one router-managed
  SSE response.
- On connect emit exactly one `server.connected`.
- Do not forward owner or control `server.connected` frames.
- Do not forward owner or control `server.heartbeat` frames.
- Emit router `server.heartbeat` every 10 seconds.
- Every other parsed SSE data frame is forwarded unchanged to every matching
  downstream client.
- Frames from one upstream are forwarded in receive order.
- `directory` and payload fields are untouched.
- No session filtering is performed on `/global/event`.
- `/event` forwards only frames whose `directory` matches the request directory
  context, matching OpenCode's native instance stream.
- Disconnects remove downstream client state; upstream streams remain while the
  owner lives.

### 5.3 Ordering And Duplication

- Each session event is emitted by exactly one owner.
- Control serve MUST NOT receive session traffic, so it cannot emit duplicate
  session events.
- Router MUST NOT synthesize message, status, or prompt events.
- The event ID and payload received from OpenCode are forwarded as-is.

---

## 6. Owner Lifecycle

### 6.1 Ensure Owner

`ensureOwner(sessionID, directory?)`:

1. Join the start of this session's owner if one is in progress.
2. If the entry's process is alive, wait for `/global/health` and reuse it. Fail
   when it does not answer in time, or replace it when it is stuck (section 3.2).
3. Otherwise remove the stale entry.
4. Allocate free loopback port.
5. Spawn `opencode serve --hostname 127.0.0.1 --port <port>` detached with
   `OPENCODE_DB`.
6. Wait for `/global/health` with timeout.
7. Write registry entry.
8. Open upstream event stream and attach to fanout.

Second caller for the same session receives the same owner.

### 6.2 Stop, Close, Reap

- Session Stop (`abort`/`interrupt`) forwards to the owner HTTP API. Owner stays
  alive.
- Owner death is detected by child exit, failed health checks, or upstream SSE
  disconnect. Router removes the entry; next session traffic restarts it.
- Explicit session delete/close stops the owner with a bounded SIGTERM then
  SIGKILL.
- Idle reap runs periodically: owner PID is eligible only when its session
  status is `idle` (or absent), no client SSE/API request touched it for the
  grace period, and a minimum lifetime elapsed. Active turns are never reaped.
- Router shutdown stops control and all owners only when the host/VM shuts down
  or an explicit router stop command is issued.

### 6.3 Halt Semantics

- Owner PID is the agent process for one session. Halt on an owner PID kills
  only that session's owner and descendants.
- Router PID and control PID are infrastructure processes. Process control UI
  SHALL mark them as shared infrastructure and require an explicit confirm
  stating DB-wide impact; normal session control uses Stop/abort.
- Portal process control resolves owners through `/__oc/owners` for accurate
  tree attribution and staleness checks.

### 6.4 Status And Restart Commands

`make oc-status` lists the sessions of OpenCode 1, OpenCode 2 and every running
VM. `ARGS="--watch"` refreshes it and `ARGS="--json"` prints JSON.

| State | Meaning |
| --- | --- |
| `idle` | nothing runs and nothing is asked |
| `running` | a response, subagent or OpenCode 2 background job runs |
| `waiting` | a question or permission request is open |
| `unknown` | a check failed; never treated as idle |

`make oc-restart` restarts idle sessions only:

1. It shows all sessions and warns about every running, waiting or unknown one.
2. It asks for confirmation, then restarts the idle ones. The router checks each
   session again before it stops the server.
3. It lists the others and waits. The user finishes or pauses them and presses
   Enter to check again, or `s` to skip.

It never aborts, forces or resumes work. It leaves the session it runs in alone.
Without a terminal it asks nothing and does not wait. `--idle-only` skips step 3,
`--dry-run` changes nothing, and `--source`, `--db` and `--session` select
sessions. Exit codes: 0 done, 1 failed, 3 some sessions were left alone.

A router without `canRestart` is restarted as a whole, once all its sessions are
idle. `--routers` does this for every selected router. The router of a VM is a
root service, so its restart is left to the operator.

Servers without a listed router are reported and never stopped. In a VM the
helper `workspace/scripts/oc-sessions.mjs` is sent through the backend `exec`, so
the VM needs no new files to be listed.

---

## 7. Universal Auto-Attach

### 7.1 Wrapper Flow

For every `oc` invocation that starts, continues, or resumes a session:

- interactive TUI, `--mini`, and flag-only session resume;
- `oc <task>`, `oc run ...`, and the `oc` double-dash command form;
- `--continue`, `--session`, `--fork`, and `--run-mod`.

Steps:

1. Resolve DB as today.
2. Run `oc-session-router ensure --db <db>` and capture the router URL.
3. Interactive TUI: run
   `opencode attach <routerUrl> --dir <original_pwd> <translated flags>`.
4. One-shot/run: run
   `opencode run --dir <original_pwd> [--agent <name>] [--variant <effort>] --attach <routerUrl> <run args>`.
5. `--run-mod`: send `POST /__oc/run-mod?session=<sid>` with optional `directory`
   and `force=1`, then attach with `--session <sid>`. The router restarts that
   session's idle owner with the replay flags in its environment. It answers 409
   when the session is busy. The router drops these flags from its own
   environment, so they reach no other session.
6. Replace the wrapper process with `exec`.

The wrapper SHALL NOT execute a session-starting or session-resuming OpenCode
command without `--attach <routerUrl>`. An explicit operator
`--attach <url>` is honored unchanged.

Only non-session commands MAY remain direct:

- help/version;
- explicit server administration such as `serve` or `acp` invoked directly by
  an operator outside portal and `oc` session flows;
- explicit double-dash command-form invocations (`oc` `--` `<command>`) that
  start or continue no session.

### 7.2 Flag Preservation

`opencode attach` SHALL accept and pass through TUI options when upstream
OpenCode provides them:

- `--model`/`-m`
- `--agent`
- `--prompt`
- `--auto`
- `--yolo` (hidden)
- `--dangerously-skip-permissions` (hidden)
- `--continue`/`-c`
- `--session`/`-s`
- `--fork`
- `--mini`

`opencode attach` maps them into the same TUI `args` used by the default TUI
command. `--variant` remains handled by the wrapper/config as today.

Router routing uses native `serve`, `attach`, and `run --attach` options. It
SHALL NOT depend on unapproved OpenCode source changes. One-shot paths use
`run --attach`, so flags such as `--model`, `--agent`, and `--auto` work with
the installed binary.

### 7.3 TUI Behavior

- Closing the TUI disconnects the client only.
- Navigating to another session keeps the TUI attached to the router.
- The router routes requests for the selected session to that session's owner.
- The TUI never starts or owns an HTTP server in this mode.

---

## 8. OpenCode Binary Compatibility

1. Keep `opencode serve` unchanged; it remains the owner process.
2. Keep `opencode attach` and `opencode run --attach` unchanged; they are the
   client transports.
3. Attach TUI flag parity is an upstream/operator-approved change. Router
   routing does not require it and SHALL NOT be implemented by modifying
   OpenCode source without explicit approval.
4. No gRPC or new transport is added.

---

## 9. Portal Integration

### 9.1 Proxy

`proxyOcRequest` resolves the router URL for `(source, db)` instead of the
portal-owned per-DB server and forwards HTTP/SSE to the router. Portal session
callers hit the router, so they share the owner process with attached TUIs.

Remove for normal owned sessions:

- prompt GET merge and external prompt bridge routes;
- synthetic permission/question live-sync events;
- synthetic message/status snapshot polling for parallel clients;
- detached abort interception and red stop-button CSS overrides;
- `inferredActiveTool` and transcript-only active inference.

### 9.2 Presence And Session State

- Presence GET includes owner PIDs and attached client processes from router
  metadata and process scan.
- Session state uses owner status maps and pending prompts from `/__oc/owners`
  plus owner aggregate endpoints.
- Historical DB sessions with leftover open parts and no live owner map to
  `interrupted`/`done`, never active.

### 9.3 Process Control

- Stop route forwards native abort to router; no three-layer bridge escalation
  in the normal path.
- Process tree marks owner PIDs as session processes and router/control PIDs as
  shared infrastructure.
- Halt on owner PID terminates one session; halt on infrastructure warns.

---

## 10. VM Parity

- The same router/owner helper runs inside a VM through the shared workspace
  scripts or a placed copy.
- Portal reaches the VM router through the existing VM tunnel.
- VM routers and owners use the same registry schema and event merge logic.
- VM service discovery uses `/__oc/owners` or registry queried via the helper.
- The VM standalone web UI service SHALL run the router helper `serve` on port
  4096 instead of `opencode web` directly. The router fronts its control serve
  and per-session owners, so the web UI shares the owner path.

---

## 11. Migration

1. Land this REQ/SPEC and mark the bridge spec superseded.
2. Land router daemon and helper script with unit tests.
3. Update `oc` wrapper to route interactive, `run`, direct `run`, and
   `--run-mod` paths through the router.
4. Update portal proxy, presence, session state, and process control.
5. Keep upstream `opencode attach` flag pass-through separate and
   operator-approved; router routing does not require it.
6. Remove prompt bridge, synthetic live-sync, and bridge stop escalation from the
   active path. The plugin package and socket may remain temporarily for old
   bare TUIs, but no new session SHALL use them.
7. Restart portal and launch new TUIs through the updated wrapper.
8. Delete old bridge code after old TUIs are retired.

---

## 12. Tests

- Router registry lock/atomic write/stale cleanup.
- Two ensures return one owner; different sessions return different owners.
- TUI close leaves owner process alive.
- Stop aborts owner session without killing owner.
- Halt owner kills only that session.
- Router session path routing for v1 and v2 session, prompt, abort paths.
- Prompt requestID owner lookup.
- Status/prompt aggregation over multiple owners.
- `/global/event` fanout: all clients receive every owner frame once; no
  duplicate connected/heartbeat; ordering per owner; reconnect behavior.
- Session creation spawns an owner; list reads DB without spawning owners.
- Portal proxy routes session traffic to owner.
- Old DB session with open parts is not active.
- Wrapper auto-attach flag translation, routed `run`/direct-`run`/`--run-mod`,
  and non-session raw commands.
- VM router helper placement and tunnel routing.
