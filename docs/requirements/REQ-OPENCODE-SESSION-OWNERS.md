# REQ-OPENCODE-SESSION-OWNERS: Per-Session Agent Owners and Session Router

**Document ID:** WS-REQ-OPENCODE-SESSION-OWNERS-v1.0
**Date:** 2026-12-21
**Status:** Draft
**Type:** Requirements
**Spec:** [SPEC-OPENCODE-SESSION-OWNERS](../specifications/SPEC-OPENCODE-SESSION-OWNERS.md)

---

## 1. Purpose

Give every active OpenCode session its own detached agent process.

The owning process is an `opencode serve` instance. TUI windows and portal web
views are clients. Closing a TUI SHALL NOT stop the owner or its in-flight work.

A local session router fronts the owners. Clients never address owner ports
directly. The router preserves native multi-client behavior within one session
and enforces process isolation across sessions.

This requirement replaces the agent-control-bridge socket topology and the
multi-process synthetic live-sync topology for the normal session path.

---

## 2. Terminology

| Term | Meaning |
| --- | --- |
| Owner | Detached `opencode serve` process dedicated to one session. |
| Supervisor | Host or VM component that starts, registers, health-checks, and stops owners. |
| Router | Local HTTP/SSE front that dispatches requests to the session owner and merges owner event streams. |
| Client | TUI window, portal iframe, or API caller connected through the router. |
| Owner key | `source` + `db` + `sessionID`. |
| Owner registry | Durable list of live owners keyed by owner key. |
| Session traffic | Any request whose effect or read is scoped to one session. |

---

## 3. Requirements

### 3.1 Owner Process Isolation

- REQ-OS01.1: Each active session SHALL have at most one owner process.
- REQ-OS01.2: Each owner SHALL be a detached `opencode serve` process.
- REQ-OS01.3: An owner SHALL be started in its own session/process group so it
  is independent of any TUI or portal process.
- REQ-OS01.4: An owner SHALL bind only loopback.
- REQ-OS01.5: An owner SHALL receive the session's `OPENCODE_DB` and directory
  in its environment and request context.
- REQ-OS01.6: A session turn SHALL execute only in that session's owner.
- REQ-OS01.7: A second client for the same session SHALL attach to the existing
  owner and SHALL NOT start another owner.
- REQ-OS01.8: A client for a different session SHALL NOT send session traffic
  to another session's owner.
- REQ-OS01.9: Killing or halting an owner SHALL end only that owner's session
  work.
- REQ-OS01.10: A failed or crashed owner SHALL be replaced on the next session
  request.

### 3.2 Owner Lifecycle

- REQ-OS02.1: The registry SHALL be keyed by `source`, `db`, and `sessionID`.
- REQ-OS02.2: Owner startup SHALL hold a per-key lock to prevent duplicate
  owners.
- REQ-OS02.3: Startup SHALL reuse a registry owner only after PID, identity, and
  `/global/health` checks pass.
- REQ-OS02.4: Stale registry entries SHALL be removed. An entry is stale only when
  its process is gone or its PID now runs another command. A live router that does
  not answer SHALL cause an error and SHALL NOT be replaced.
- REQ-OS02.4a: A server that does not answer SHALL be kept, and its requests SHALL
  fail with a retry hint. It SHALL be stopped and replaced only after unbroken
  silence for a set limit, 3 minutes by default. This holds for owners and the
  control server.
- REQ-OS02.4b: A new router SHALL take over the running servers of a crashed one.
  It SHALL stop servers that were still starting.
- REQ-OS02.4c: A slow start SHALL continue in the background and SHALL NOT be
  repeated. Failed starts SHALL be spaced out.
- REQ-OS02.5: The supervisor SHALL allocate a free loopback port for each owner.
- REQ-OS02.6: Closing a TUI or portal view SHALL NOT stop the owner.
- REQ-OS02.7: Disconnecting the last client SHALL NOT stop the owner while a
  turn is active.
- REQ-OS02.8: An idle owner MAY be reaped only when it is idle and has no
  clients, after a grace period.
- REQ-OS02.9: An owner SHALL stop on explicit session delete/close, owner
  crash, or host/VM shutdown.
- REQ-OS02.10: Stop SHALL abort the turn and SHALL NOT kill the owner.
- REQ-OS02.11: Halt on an owner PID SHALL terminate that session owner and its
  children only.

### 3.3 Session Router

- REQ-OS03.1: Clients SHALL connect to one router URL.
- REQ-OS03.2: The router SHALL resolve every session-scoped request to the
  owner for that `sessionID`.
- REQ-OS03.3: The router SHALL cover `session`, `api/session`, message, prompt
  upload, abort/interrupt, permission, and question routes.
- REQ-OS03.4: Prompt reply routes without a session ID in the path SHALL resolve
  the owner from a `requestID -> owner` map.
- REQ-OS03.5: `/session/status`, `/permission`, and `/question` SHALL aggregate
  live owners and SHALL include only entries owned by live owners.
- REQ-OS03.6: `POST /session` and equivalent v2 create routes SHALL ask the
  supervisor to create the session and its owner before returning.
- REQ-OS03.7: Session list and history reads SHALL read the shared database
  without starting one owner per listed session.
- REQ-OS03.8: The router SHALL NOT expose direct owner URLs to clients.
- REQ-OS03.9: The router SHALL route TUI navigation between sessions without
  blocking it; each selected session uses its own owner.
- REQ-OS03.10: Router requests for a session with no owner SHALL trigger owner
  startup when the request can start or update a session.
- REQ-OS03.11: Router errors SHALL be bounded and SHALL not hang clients when an
  owner is missing. A temporary failure SHALL return 503 with a reason and a
  `Retry-After` header.

### 3.4 Event Fanout

- REQ-OS04.1: The router SHALL expose `/global/event` and `/event` as native
  SSE streams.
- REQ-OS04.2: The router SHALL open one upstream `/global/event` stream per live
  owner.
- REQ-OS04.3: The router SHALL forward every owner frame to every connected
  client SSE stream unchanged.
- REQ-OS04.4: The router SHALL preserve per-owner frame order.
- REQ-OS04.5: The router SHALL NOT filter out session events.
- REQ-OS04.6: A session event SHALL be emitted only by that session's owner.
- REQ-OS04.7: The router SHALL emit one router-level `server.connected` frame
  per client connection.
- REQ-OS04.8: The router SHALL suppress duplicate owner `server.connected` and
  `server.heartbeat` frames and provide its own heartbeat.
- REQ-OS04.9: New owner streams SHALL attach to existing routers dynamically;
  removed owners SHALL detach cleanly.
- REQ-OS04.10: Native directory and payload fields SHALL remain intact.
- REQ-OS04.11: Multiple clients in one session SHALL receive the same native
  events; one prompt reply or abort SHALL update all clients.

### 3.5 TUI Integration

- REQ-OS05.1: `oc` SHALL ensure the router and session owner exist before any
  invocation that starts, continues, or resumes a session.
- REQ-OS05.2: `oc` SHALL route interactive and one-shot session clients through
  the router URL instead of an owner URL or a local in-process server.
- REQ-OS05.3: `oc` SHALL preserve existing session, continue, fork, model,
  agent, prompt, and auto-approval flags when routing.
- REQ-OS05.4: Closing the TUI SHALL only disconnect the client.
- REQ-OS05.5: `opencode attach` SHALL accept the same TUI options as the normal
  TUI command when upstream OpenCode provides them; router routing SHALL NOT
  depend on unapproved OpenCode source changes.
- REQ-OS05.6: A TUI switching sessions SHALL remain connected to the router and
  SHALL route each session through that session's owner.
- REQ-OS05.7: All `oc` session paths SHALL route through the router. This
  includes `oc <task>`, `oc run ...`, the `oc` double-dash command form
  (`oc` `--` `run ...`), interactive TUI, `--continue`, `--session`, `--fork`,
  and `--run-mod`. The wrapper SHALL NOT start a local in-process OpenCode
  server for session work. Help, version, and explicit server administration
  commands MAY remain direct. An explicit operator `--attach <url>` SHALL be
  honored.
- REQ-OS05.8: Portal-created sessions SHALL get their own owner process; the
  portal acts as a client and the owner holds the server role.
- REQ-OS05.9: The VM standalone web UI service SHALL run the router helper on
  port 4096 instead of `opencode web` directly, so its sessions use owners.

### 3.6 Portal Integration

- REQ-OS06.1: Portal proxy SHALL route session traffic through the owner router.
- REQ-OS06.2: Portal UI stop SHALL forward native session abort to the owner.
- REQ-OS06.3: Portal UI messages and prompt replies SHALL go to the owner.
- REQ-OS06.4: Portal session state SHALL use live owner status and prompt data;
  historical database transcript alone SHALL NOT mark a session active.
- REQ-OS06.5: Portal SHALL NOT require the prompt bridge, synthetic live-sync
  event injection, or detached stop-button handling for owned sessions.
- REQ-OS06.6: Presence counts SHALL include portal views and attached TUI
  clients for the session.

### 3.7 Source And VM Parity

- REQ-OS07.1: The same owner supervisor and router contract SHALL apply to host
  and VM sources.
- REQ-OS07.2: The portal SHALL reach a VM router through the existing VM tunnel.
- REQ-OS07.3: Owner keys SHALL include `source` and `db` to keep VM and host
  sessions isolated.
- REQ-OS07.4: VM owner lifecycle SHALL survive portal restarts where the VM
  remains running.

### 3.8 Security And Observability

- REQ-OS08.1: Owner ports and router ports SHALL listen on loopback only.
- REQ-OS08.2: Registry files and locks SHALL be owned by the current user and
  SHALL NOT be world-writable.
- REQ-OS08.3: Registry writes SHALL be atomic.
- REQ-OS08.4: Start, reuse, stop, reap, and routing failure events SHALL be
  logged without prompt or message content.
- REQ-OS08.5: An owner URL SHALL NOT be accepted from client input.
- REQ-OS08.6: Request bodies and SSE frames SHALL be forwarded without size
  amplification beyond existing OpenCode limits.

### 3.9 Shared Policy

- REQ-OS09.1: Subagents, web search, the shell timeout and agent colors SHALL be
  set in one tracked file, `workspace/config/opencode/policy.json`.
- REQ-OS09.2: The router SHALL apply the policy to every server it starts. The
  environment of the client that started the router SHALL NOT change it.
- REQ-OS09.3: Subagents SHALL be off by default while child sessions do not pass
  the same moderation and alignment gates as their parent.
- REQ-OS09.4: A missing or invalid policy SHALL prevent the router from starting.
- REQ-OS09.5: The router SHALL check the live agent permissions of a new server
  and SHALL NOT use a server that breaks the policy.
- REQ-OS09.6: After a policy change, an idle owner SHALL be replaced before its
  next prompt. A busy owner SHALL NOT be interrupted.
- REQ-OS09.7: `--set-ctx` SHALL change the context size of one session only: the
  session the command resumes, or a new session. It SHALL work on a running
  router. A busy session SHALL cause an error, and no file SHALL change then. The
  size SHALL hold when the session's server or the router restarts.
- REQ-OS09.9: `--run-mod` and `--run-mod-force` SHALL affect only the requested
  session, also on a running router. A busy session SHALL cause an error.
- REQ-OS09.8: These rules SHALL hold for OpenCode 1 and OpenCode 2, on the host
  and in VMs.

---

## 4. Out Of Scope

- Replacing OpenCode HTTP/SSE with gRPC or another transport.
- Direct SQLite writes from the portal.
- Cross-session shared event injection.
- Multi-user shared owner processes.
- Postgres migration (future storage scalability note).

---

## 5. Acceptance

1. Starting `oc -s ses_A` starts one detached owner for `ses_A` and attaches the
   TUI to the router.
2. Closing that TUI leaves the owner and its running turn alive.
3. Reopening `oc -s ses_A` attaches to the same owner.
4. Simultaneously opening `ses_B` starts a separate owner.
5. A prompt sent to `ses_B` executes only in the `ses_B` owner process.
6. Halting the `ses_A` owner ends only `ses_A` work.
7. Two TUIs and portal views on one session all receive native messages,
   status, permission, question, and abort events.
8. Navigation from `ses_A` to `ses_B` in one TUI routes correctly to both
   owners.
9. Portal-created sessions receive dedicated owner processes.
10. Stop aborts one session without killing its owner.
11. Stale registry entries and dead owners are cleaned up on access.
12. All format, lint, type-check, unit, component, and targeted live checks pass.
