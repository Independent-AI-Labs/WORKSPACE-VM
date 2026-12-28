# REQ-OPENCODE2: OpenCode 2.x Wrapper and Full Feature Parity

**Document ID:** WS-REQ-OPENCODE2-v1.0
**Date:** 2026-12-23
**Status:** Draft
**Type:** Requirements
**Spec:** [SPEC-OPENCODE2](../specifications/SPEC-OPENCODE2.md)

---

## 1. Purpose

Provide an `oc2` wrapper for the pre-built OpenCode 2.x line.

The wrapper SHALL reproduce the workspace feature set currently layered on the
OpenCode 1.x `oc` wrapper.

The wrapper SHALL target the published `@opencode/cli` package and its pre-built
binary.

The wrapper SHALL fully isolate its configuration, state, data, runtime, and
plugins from OpenCode 1.x.

The `ocb` source-build wrapper SHALL NOT be modified.

---

## 2. Scope

### 2.1 In Scope

- Pre-built OpenCode 2.x binary discovery and pinning.
- `oc2` launcher and `oc2 bg` background job management.
- Wrapper config seeding, environment loading, and direct command passthrough.
- Per-repository SQLite database sharding, cross-shard session resume, shard
  backup and rotation, and project-id reconciliation.
- Per-session ownership, local router, event fanout, and multi-client behavior.
- Gateway provider auth plugins and provider configuration generation.
- Response moderation, including its TUI, CLI, classifier, replay, path-access,
  and task-alignment features.
- TODO elapsed timer plugin.
- Agent control bridge plugin and socket protocol.
- Thinking-effort selection, model context overrides, and session variant
  updates.
- Supervised background jobs.
- Portal proxy, presence, session state, prompt routing, and process control.
- Installers, verification, status, and uninstall commands.
- Host and VM parity.
- Unit, integration, isolation, and live verification.

### 2.2 Out of Scope

- Source builds of OpenCode 2.x.
- Changes to `ocb`.
- Changes to the OpenCode 1.x `oc` wrapper or its behavior.
- Shared V1/V2 configuration, state, data, plugins, or databases.
- Upstream OpenCode source modifications used to satisfy wrapper requirements.
- Multi-user shared routers or shared owners.
- Migration of existing V1 sessions into V2 databases.

---

## 3. Terminology

| Term | Meaning |
| --- | --- |
| OC2 | The OpenCode 2.x integration defined by this document. |
| V2 | The pre-built OpenCode 2.x binary and its public APIs. |
| V1 | The existing OpenCode 1.x `oc` integration. |
| OC2_HOME | Root directory holding all OC2-owned config, data, state, cache, and runtime files. |
| Pre-built binary | The executable installed by the pinned `@opencode/cli` package. |
| Shard | One SQLite database under the OC2 data root, keyed by git repository root. |
| Owner | Process that executes session work for exactly one session. |
| Router | Loopback HTTP and SSE front that dispatches session traffic to owners. |
| Client | TUI, portal view, API caller, or one-shot run attached to the router. |
| Registry | Atomic runtime state describing routers, owners, and locks. |
| Gateway | WORKSPACE-GATEWAY service providing auth methods and model routes. |
| Plugin package | A new OpenCode 2.x package owned by the workspace. |

---

## 4. Functional Requirements

### 4.1 Distribution, Launcher, and Isolation

- REQ-OC2-01.01: The integration SHALL use the pre-built `@opencode/cli`
  package. It SHALL NOT build OpenCode from source.
- REQ-OC2-01.02: The package version SHALL be pinned in the workspace dependency
  manifest and lockfile.
- REQ-OC2-01.03: A new executable `oc2` SHALL be installed beside `oc` without
  changing `oc`.
- REQ-OC2-01.04: `oc2` SHALL resolve the pre-built binary through one explicit
  source or fail with a remediation message.
- REQ-OC2-01.05: `OC2_BINARY` SHALL override the binary path for tests and
  operator diagnostics.
- REQ-OC2-01.06: `oc2` SHALL support `--help` and `--version`.
- REQ-OC2-01.07: `oc2 bg <command>` SHALL manage supervised background jobs.
- REQ-OC2-01.08: All OC2 child processes SHALL receive an isolated config,
  data, state, cache, and runtime root.
- REQ-OC2-01.09: OC2 SHALL NOT read or write V1 config directories, V1 state
  files, V1 data directories, V1 databases, or V1 plugin links.
- REQ-OC2-01.10: OC2 SHALL NOT write into V1 plugin discovery directories.
- REQ-OC2-01.11: OC2 SHALL fail explicitly when isolation roots cannot be
  created or are writable by other users.
- REQ-OC2-01.12: OC2 SHALL NOT modify V1 database files even when both binaries
  share a user account.

### 4.2 Wrapper Configuration and Dispatch

- REQ-OC2-02.01: The wrapper SHALL load `<workspace>/.env` before child startup.
- REQ-OC2-02.02: The wrapper SHALL write `workspace-environment.md` into the OC2
  config root.
- REQ-OC2-02.03: The wrapper SHALL seed V2-compatible config, system
  instructions, and the `answer` agent into the OC2 config root.
- REQ-OC2-02.04: The wrapper SHALL preserve existing operator-authored config
  files.
- REQ-OC2-02.05: The wrapper SHALL apply the workspace tool, agent, permission,
  and timeout settings using V2-supported configuration fields.
- REQ-OC2-02.06: `oc2` SHALL accept `--agent <name>` and `--agent=<name>`.
- REQ-OC2-02.07: `oc2` SHALL accept `--set-ctx <provider>/<model> <size>`.
- REQ-OC2-02.08: `--set-ctx` SHALL resolve provider and model keys before
  configured display names.
- REQ-OC2-02.09: `--set-ctx` SHALL validate positive integer sizes.
- REQ-OC2-02.10: `--persist` SHALL require `--set-ctx` and SHALL update the V2
  config file with a backup.
- REQ-OC2-02.11: `--set-ctx` SHALL change one session only, also on a running
  router. It SHALL fail when that session is busy. The size SHALL hold when the
  session's server or the router restarts.
- REQ-OC2-02.12: `oc2`, a bare `--`, then arguments SHALL bypass task conversion and dispatch
  the given V2 command.
- REQ-OC2-02.13: Help, version, and explicit server administration SHALL remain
  direct commands.
- REQ-OC2-02.14: Unknown arguments SHALL pass through unchanged.
- REQ-OC2-02.15: The wrapper SHALL preserve explicit `--attach` values.
- REQ-OC2-02.16: The wrapper SHALL route interactive, one-shot, continue,
  session, fork, and moderation replay paths through the router.
- REQ-OC2-02.17: The wrapper SHALL translate V1 wrapper flags into the V2 CLI
  surface supported by the pinned binary.
- REQ-OC2-02.18: Unsupported V2 flags SHALL fail explicitly with a clear error.

### 4.3 Database Sharding

- REQ-OC2-03.01: With no explicit database selection, OC2 SHALL derive the
  shard from the git repository toplevel.
- REQ-OC2-03.02: The shard name SHALL be
  `shard-<sha256(realpath(git_root))[0:16]>.db`.
- REQ-OC2-03.03: All shards SHALL live under the OC2 data root.
- REQ-OC2-03.04: An explicit `--db <name>` or `--db=<name>` SHALL bypass
  derivation.
- REQ-OC2-03.05: A pre-set `OPENCODE_DB` SHALL bypass derivation.
- REQ-OC2-03.06: `--mono` SHALL select the V2 default monolith database for one
  invocation.
- REQ-OC2-03.07: `--mono` SHALL win over a pre-set `OPENCODE_DB`.
- REQ-OC2-03.08: Combining `--mono` with `--db` SHALL fail with exit code 2.
- REQ-OC2-03.09: The wrapper SHALL append `hash<TAB>git-root` to
  `<OC2 data root>/shards.tsv` once per shard.
- REQ-OC2-03.10: The wrapper SHALL print the selected database to stderr.
- REQ-OC2-03.11: A non-git invocation SHALL use V2 default database naming.
- REQ-OC2-03.12: A failed git-root lookup SHALL emit a clear warning and SHALL
  continue with the default database.
- REQ-OC2-03.13: A `ses_*` argument SHALL trigger cross-shard owner lookup when
  no `--db` or `--mono` was supplied.
- REQ-OC2-03.14: Cross-shard lookup SHALL inspect only OC2-owned databases.
- REQ-OC2-03.15: Cross-shard lookup SHALL use V2 schema queries and SHALL NOT
  use V1 `session` or `part` tables.
- REQ-OC2-03.16: An owned session SHALL select its shard before router or
  launch work.
- REQ-OC2-03.17: The wrapper SHALL reconcile superseded project IDs for derived
  shards.
- REQ-OC2-03.18: Project reconciliation SHALL compute the canonical ID using
  the V2 project resolution contract.
- REQ-OC2-03.19: Project reconciliation SHALL be idempotent.
- REQ-OC2-03.20: Project reconciliation SHALL be a no-op when the V2 schema
  has no matching project records.
- REQ-OC2-03.21: Project reconciliation failure SHALL warn and SHALL NOT block
  launch.
- REQ-OC2-03.22: Shard rotation SHALL refuse to rotate a database in use.
- REQ-OC2-03.23: Shard rotation SHALL create a timestamped backup outside the
  active data root.
- REQ-OC2-03.24: Shard rotation SHALL verify backup integrity before replacing
  the source shard.
- REQ-OC2-03.25: Shard rotation SHALL preserve restrictive file permissions.
- REQ-OC2-03.26: All DB and router operations SHALL target the exact OC2 shard
  even when the V2 shared server is already running.
- REQ-OC2-03.27: The shard selection SHALL be passed to every server and client
  process for that session owner.
- REQ-OC2-03.28: OC2 SHALL NOT use the V1 data root for any shard.
- REQ-OC2-03.29: Shards SHALL remain on encrypted home storage.
- REQ-OC2-03.30: The `shards.tsv` registry SHALL use the same hash and root
  mapping as the derived shard name.

### 4.4 Routing, Ownership, and Multi-Client

- REQ-OC2-04.01: Each active session SHALL have at most one owner.
- REQ-OC2-04.02: Session work SHALL execute only in that session's owner.
- REQ-OC2-04.03: An owner SHALL receive the session database and working
  directory in its environment and request context.
- REQ-OC2-04.04: A second client for the same session SHALL attach to the
  existing owner.
- REQ-OC2-04.05: A client for a different session SHALL NOT use another
  session's owner.
- REQ-OC2-04.06: Closing a TUI or portal view SHALL NOT stop the owner.
- REQ-OC2-04.07: Disconnecting the last client SHALL NOT stop an active turn.
- REQ-OC2-04.08: An idle owner MAY be reaped only after a grace period with no
  clients and no active turn.
- REQ-OC2-04.09: Owners SHALL bind loopback only.
- REQ-OC2-04.10: Owner startup SHALL be guarded by a per-session lock.
- REQ-OC2-04.11: Owner reuse SHALL verify PID identity and health.
- REQ-OC2-04.12: Stale owner and router registry entries SHALL be removed.
- REQ-OC2-04.13: The router SHALL be the only client-facing endpoint.
- REQ-OC2-04.14: The router SHALL resolve all session-scoped paths and
  request-ID mappings against the V2 server API.
- REQ-OC2-04.15: The router SHALL cover session, message, prompt, interrupt,
  permission, question, model, and agent routes used by V2 clients.
- REQ-OC2-04.16: Session list and history reads SHALL use the shared database
  without starting owners for listed sessions.
- REQ-OC2-04.17: Session creation SHALL ensure an owner before returning when
  the client starts work.
- REQ-OC2-04.18: The router SHALL aggregate status, permission, and question
  lists from live owners and the control server.
- REQ-OC2-04.19: Aggregated entries SHALL be deduplicated by ID.
- REQ-OC2-04.20: Live owner entries SHALL override stale control entries.
- REQ-OC2-04.21: The router SHALL expose native global and scoped event
  streams.
- REQ-OC2-04.22: The router SHALL open one upstream event stream per live
  owner.
- REQ-OC2-04.23: The router SHALL forward every owner frame to every matching
  client stream unchanged.
- REQ-OC2-04.24: The router SHALL preserve per-owner frame ordering.
- REQ-OC2-04.25: The router SHALL emit one connected frame per client
  connection and SHALL suppress duplicate owner connected and heartbeat frames.
- REQ-OC2-04.26: The router SHALL provide its own heartbeat.
- REQ-OC2-04.27: One prompt reply or interrupt SHALL update all clients for
  that session.
- REQ-OC2-04.28: Router errors SHALL be bounded and SHALL NOT hang clients.
- REQ-OC2-04.29: The router SHALL NOT expose owner URLs to clients.
- REQ-OC2-04.30: The router SHALL work with the V2 shared background server
  contract without creating duplicate session execution.
- REQ-OC2-04.31: OC2 SHALL NOT depend on unapproved V2 source changes.
- REQ-OC2-04.32: Host and VM deployments SHALL use the same router and owner
  contract.
- REQ-OC2-04.33: Owner keys SHALL include source, database, and session ID.
- REQ-OC2-04.34: Silent servers, slow or failed starts, and crashed routers SHALL
  be handled as in REQ-OS02.4a to REQ-OS02.4c and REQ-OS03.11.

### 4.5 Gateway Auth and Provider Config Generation

- REQ-OC2-05.01: Gateway auth plugins SHALL live in a new V2 plugin package
  owned by WORKSPACE-GATEWAY.
- REQ-OC2-05.02: The V2 auth package SHALL depend on the published V2 plugin
  package only. Local source packages are excluded.
- REQ-OC2-05.03: Provider routes and auth methods SHALL come from gateway
  metadata.
- REQ-OC2-05.04: The plugin SHALL support device authorization flows.
- REQ-OC2-05.05: The plugin SHALL support browser authorization-code PKCE
  flows.
- REQ-OC2-05.06: The plugin SHALL support client-side OAuth engines declared
  by gateway metadata.
- REQ-OC2-05.07: The plugin SHALL register one method per gateway auth entry
  and, for client engines, an `oauth` alias so OAuth records imported
  from V1 `auth.json` resolve the same refresh handler.
- REQ-OC2-05.08: The plugin SHALL return gateway-issued credentials to V2.
- REQ-OC2-05.09: The plugin SHALL NOT contact upstream OAuth endpoints for
  gateway-executed flows.
- REQ-OC2-05.10: The plugin SHALL preserve upstream refresh-token handling in
  the gateway for gateway-executed flows.
- REQ-OC2-05.11: The client-side Anthropic and Grok engines SHALL re-key
  authorize, callback, refresh, and persistence writes to the gateway provider
  ID.
- REQ-OC2-05.12: Prefixed message routes SHALL retain the required `beta=true`
  query for the Anthropic engine.
- REQ-OC2-05.13: Provider configuration generation SHALL emit V2-native
  `plugins` entries and provider blocks.
- REQ-OC2-05.14: Provider configuration generation SHALL be idempotent.
- REQ-OC2-05.15: Provider configuration generation SHALL preserve unrelated
  V2 config fields.
- REQ-OC2-05.16: Login scripts SHALL target the OC2 config and data roots.
- REQ-OC2-05.17: Login scripts SHALL NOT modify V1 `auth.json` or V1 provider
  blocks.
- REQ-OC2-05.18: Gateway auth state SHALL be invalidated or isolated when OC2
  roots are removed.
- REQ-OC2-05.19: Auth failures SHALL surface provider and method context.
- REQ-OC2-05.20: Existing gateway provider OAuth routes and provider sync
  contracts SHALL remain compatible with V1.
- REQ-OC2-05.21: OC2 provider setup SHALL require a healthy WORKSPACE-GATEWAY
  service exposing the provider-sync route at `/gateway/providers*`.
- REQ-OC2-05.22: The gateway-side provider catalog SHALL be refreshed through
  `POST <gateway>/gateway/providers/sync` before client setup when stale or
  missing.
- REQ-OC2-05.23: Provider discovery SHALL read `GET <gateway>/gateway/providers`
  and use the returned provider IDs.
- REQ-OC2-05.24: OC2 provider setup SHALL read the per-provider block from
  `GET <gateway>/gateway/providers/<id>/opencode`.
- REQ-OC2-05.25: The provider response `provider` block, including its `name`,
  `npm`, route-derived `options.baseURL`, model catalog, and auth metadata
  SHALL be written into V2 config without changing the gateway contract.
- REQ-OC2-05.26: `auth_methods` SHALL be the source of truth for auth UI
  methods, including `id`, `flow`, optional `label`, optional `route`, and
  optional `engine`.
- REQ-OC2-05.27: `route` SHALL be optional for `client_oauth` methods and
  required for gateway-executed OAuth methods.
- REQ-OC2-05.28: `client_oauth` without `engine` SHALL select the Anthropic
  client engine; `client_oauth` with `engine: grok` SHALL select the Grok
  client engine.
- REQ-OC2-05.29: Gateway-executed OAuth flows SHALL use the provider
  `auth_methods[].route` endpoints:
  `POST <route>/device`, `POST <route>/device/poll`,
  `POST <route>/browser`, and `POST <route>/browser/callback`.
- REQ-OC2-05.30: `device_authorization` polling SHALL treat HTTP 202 and
  `authorization_pending` as intermediate, `slow_down` as an increased poll
  interval, and terminal errors as failures with provider and method context.
- REQ-OC2-05.31: API-key and virtual-key providers SHALL write the provider
  block to V2 config and prompt for or accept the required key during setup.
- REQ-OC2-05.32: `none` and `passthrough` providers SHALL write config without
  requiring an OC2 credential.
- REQ-OC2-05.33: Client-authenticated subscription providers SHALL keep OAuth
  credentials client-side; the gateway SHALL remain a proxy for those routes.
- REQ-OC2-05.34: OC2 setup SHALL write only
  `$OC2_HOME/config/opencode/opencode.jsonc` and SHALL reject conflicting
  non-empty `config.json` or `opencode.json` siblings unless explicitly
  configured.
- REQ-OC2-05.35: OC2 setup SHALL preserve unrelated providers, models, plugins,
  instructions, and top-level config fields.
- REQ-OC2-05.36: OC2 setup SHALL support all-provider installation through an
  `--all` equivalent and single-provider installation by provider ID.
- REQ-OC2-05.37: OC2 setup SHALL support config-only installation by default
  and interactive key/OAuth setup through `--require-auth`.
- REQ-OC2-05.38: OC2 provider setup SHALL support `--gateway`, `--provider-id`,
  `--all`, `--oc2-home`, `--sync`, `--require-auth`, `--config-file`,
  `--auth-file`, `--session`, `--no-browser`, `--device-timeout`, and
  non-interactive `--no-prompt`.
- REQ-OC2-05.39: Gateway provider setup SHALL fail closed on malformed metadata,
  missing provider blocks, unsupported auth types, invalid gateway URLs, or
  missing required tools.
- REQ-OC2-05.40: Documentation SHALL name the canonical WORKSPACE-GATEWAY
  setup commands, provider IDs, auth types, metadata endpoint, provider-sync
  endpoint, and OC2 root paths.
- REQ-OC2-05.41: Provider-sync `/opencode` responses SHALL include additive
  `oc2` metadata (`config_version`, `plugin_id`, `plugin_entry`) while keeping
  all V1 fields unchanged.
- REQ-OC2-05.42: OC2 config generation SHALL validate `provider_id`, `provider`,
  `oc2.config_version == 2`, `oc2.plugin_id`, matching
  `oc2.plugin_entry.options.provider`, and HTTP(S) gateway URL before writing.
- REQ-OC2-05.43: OC2 config generation SHALL use `oc2.plugin_entry.options` and
  map the package ID to the installed OC2 plugin directory; gateway metadata
  SHALL NOT carry local filesystem paths.
- REQ-OC2-05.44: Gateway provider-sync SHALL normalize auth method metadata:
  canonicalize `authorization_code` to `authorization_code_pkce`, default label
  to method ID, omit empty routes, allow route-less `client_oauth`, and emit
  `engine` only for supported `client_oauth` engines.
- REQ-OC2-05.45: Gateway provider-sync and OC2 config generation SHALL be
  specified in WORKSPACE-GATEWAY `REQ-PROVIDER-SYNC` and
  `SPEC-PROVIDER-SYNC` as well as this document.

### 4.6 Response Moderation

- REQ-OC2-06.01: Moderation SHALL be ported to a new V2 plugin package.
- REQ-OC2-06.02: The V2 moderator SHALL preserve response eligibility,
  observation, and context selection behavior.
- REQ-OC2-06.03: The moderator SHALL preserve classifier calls, selector
  ordering, selector failover, timeouts, and verdict tooling.
- REQ-OC2-06.04: The moderator SHALL preserve continuation, status, blocker,
  compaction, and user-cancel control behavior.
- REQ-OC2-06.05: The moderator SHALL preserve model selection from config and
  `--set-mod`/`--set-mod-list`.
- REQ-OC2-06.06: The moderator SHALL preserve user-note injection and single
  ownership.
- REQ-OC2-06.07: The moderator SHALL preserve path-access moderation and safe
  directory configuration.
- REQ-OC2-06.08: The moderator SHALL preserve task-alignment evaluation and
  no-progress handling.
- REQ-OC2-06.09: The moderator SHALL preserve transient toast feedback.
- REQ-OC2-06.10: The moderator SHALL preserve audit persistence and replay.
- REQ-OC2-06.11: The moderator SHALL preserve `--run-mod` and
  `--run-mod-force`.
- REQ-OC2-06.12: The moderator SHALL provide a V2 TUI integration for sidebar
  session state and toasts.
- REQ-OC2-06.13: Moderator TUI registration SHALL use the V2 client config
  model.
- REQ-OC2-06.14: Moderator state SHALL live under the OC2 config, state, or
  data roots.
- REQ-OC2-06.15: Moderator SHALL NOT read or write V1 plugin state.
- REQ-OC2-06.16: Moderator configuration SHALL validate before install and at
  runtime.
- REQ-OC2-06.17: Moderator install, verify, status, and uninstall commands
  SHALL be provided for V2.
- REQ-OC2-06.18: Moderator failure SHALL be logged with session identity and
  SHALL NOT alter unrelated sessions.
- REQ-OC2-06.19: Moderator prompt and response text SHALL NOT be written to
  process logs outside the configured audit store.
- REQ-OC2-06.20: The moderator SHALL preserve V1 decisions for equivalent V2
  events as defined by the V2 port specification.

### 4.7 TODO Elapsed Timer

- REQ-OC2-07.01: The TODO timer SHALL be ported to a new V2 plugin package.
- REQ-OC2-07.02: The timer SHALL track elapsed time from TODO creation and
  completion across TODO updates.
- REQ-OC2-07.03: The timer SHALL update visible TODO content at minute
  granularity.
- REQ-OC2-07.04: The timer SHALL handle multiple TODO items and in-place
  updates.
- REQ-OC2-07.05: The timer SHALL reset state on session deletion, restart, or
  explicit clear.
- REQ-OC2-07.06: Timer state SHALL be scoped to the OC2 instance and session.
- REQ-OC2-07.07: The timer SHALL preserve the content format.
- REQ-OC2-07.08: Timer install, verify, status, and uninstall SHALL be
  provided for V2.
- REQ-OC2-07.09: Timer failure SHALL NOT break TODO updates.

### 4.8 Agent Control Bridge

- REQ-OC2-08.01: The bridge SHALL be ported to a new V2 plugin package.
- REQ-OC2-08.02: The bridge SHALL expose a per-user loopback or Unix socket
  endpoint.
- REQ-OC2-08.03: The bridge SHALL support ping, abort, close, and prompt
  operations.
- REQ-OC2-08.04: The bridge SHALL authenticate peer identity or enforce socket
  permissions.
- REQ-OC2-08.05: The bridge SHALL preserve process validation for target PIDs.
- REQ-OC2-08.06: The bridge SHALL support an orderly close.
- REQ-OC2-08.07: The bridge SHALL support process-shared listener ownership.
- REQ-OC2-08.08: The bridge SHALL preserve portal prompt routing.
- REQ-OC2-08.09: The bridge SHALL use V2 session and event APIs.
- REQ-OC2-08.10: The bridge SHALL NOT depend on V1 synthetic event injection.
- REQ-OC2-08.11: Bridge failures SHALL return bounded errors and SHALL NOT
  kill unrelated sessions.
- REQ-OC2-08.12: Bridge install, verify, status, and uninstall SHALL be
  provided for V2.

### 4.9 Thinking Effort and Session Variants

- REQ-OC2-09.01: `OC_THINKING_EFFORT` SHALL select the requested reasoning
  variant.
- REQ-OC2-09.02: The requested variant SHALL apply when the model defines it.
- REQ-OC2-09.03: Otherwise the minimum non-off variant SHALL apply.
- REQ-OC2-09.04: `off` and `none` SHALL NEVER be selected by the wrapper.
- REQ-OC2-09.05: The wrapper SHALL apply variants to V2 model configuration or
  state using V2-supported fields.
- REQ-OC2-09.06: Resumed sessions SHALL receive the requested variant.
- REQ-OC2-09.07: Variant updates SHALL use V2 schema or V2 API only.
- REQ-OC2-09.08: Missing models or variants SHALL warn without blocking launch.

### 4.10 Background Jobs

- REQ-OC2-10.01: `oc2 bg start` SHALL launch a supervised background job.
- REQ-OC2-10.02: `oc2 bg` SHALL support list, status, logs, wait, cancel, and
  remove.
- REQ-OC2-10.03: Background jobs SHALL record owner PID, command, state,
  timestamps, and log paths.
- REQ-OC2-10.04: Background jobs SHALL inherit OC2 isolation roots.
- REQ-OC2-10.05: Background jobs SHALL preserve the selected database and
  working directory.
- REQ-OC2-10.06: Cancellation SHALL signal only the job process tree.
- REQ-OC2-10.07: Job state SHALL live under the OC2 runtime or state root.
- REQ-OC2-10.08: Jobs SHALL NOT write V1 background state.

### 4.11 Portal Integration

- REQ-OC2-11.01: Portal SHALL route OC2 session traffic through the OC2
  router.
- REQ-OC2-11.02: Portal SHALL resolve OC2 router identity by source and
  database.
- REQ-OC2-11.03: Portal stop SHALL forward native V2 session interrupt.
- REQ-OC2-11.04: Portal prompt replies SHALL use V2 prompt or permission
  routes.
- REQ-OC2-11.05: Portal presence SHALL include OC2 owner and client counts.
- REQ-OC2-11.06: Portal session state SHALL use live owner status.
- REQ-OC2-11.07: Historical DB state alone SHALL NOT mark a session active.
- REQ-OC2-11.08: Portal process control SHALL distinguish session owners from
  shared router infrastructure.
- REQ-OC2-11.09: Halt on an owner SHALL terminate only that session owner.
- REQ-OC2-11.10: Halt on shared infrastructure SHALL require explicit
  confirmation.
- REQ-OC2-11.11: Portal SHALL read V2 schema or V2 API, never V1 tables, for
  OC2 sessions.
- REQ-OC2-11.12: Portal SHALL keep V1 OC behavior unchanged.
- REQ-OC2-11.13: Portal SHALL reach VM OC2 routers through the existing VM
  tunnel.
- REQ-OC2-11.14: Portal session indexing SHALL isolate V2 records from V1
  records.

### 4.12 Installation, Verification, and Operations

- REQ-OC2-12.01: Install scripts SHALL stage immutable release directories.
- REQ-OC2-12.02: Install scripts SHALL verify bundle identity before activation.
- REQ-OC2-12.03: Activation SHALL be atomic through symlink replacement.
- REQ-OC2-12.04: Verify SHALL check active links, file digests, config
  validity, and manifest identity.
- REQ-OC2-12.05: Status SHALL report active release, entry links, and source
  drift.
- REQ-OC2-12.06: Uninstall SHALL remove only OC2-owned links and state.
- REQ-OC2-12.07: OC2 installers SHALL NOT remove or alter V1 plugin entries.
- REQ-OC2-12.08: Make targets SHALL exist for install, verify, status,
  uninstall, and tests of each OC2 component.
- REQ-OC2-12.09: Build and install SHALL use the existing workspace toolchain.
- REQ-OC2-12.10: Installation SHALL fail closed when required tools are absent.
- REQ-OC2-12.11: OC2 logs SHALL avoid secrets, prompt bodies, and response
  bodies.
- REQ-OC2-12.12: Registry and state files SHALL be owner-only.
- REQ-OC2-12.13: Registry writes SHALL be atomic.
- REQ-OC2-12.14: Runtime ports SHALL bind loopback only.
- REQ-OC2-12.15: OC2 SHALL tolerate host restart without corrupting shard or
  registry files.

---

## 5. Non-Functional Requirements

- NFR-OC2-01: All source files SHALL stay under 512 lines.
- NFR-OC2-02: All shell scripts SHALL use `#!/bin/bash` and `set -euo pipefail`.
- NFR-OC2-03: Shell code SHALL NOT mask failures through pipelines.
- NFR-OC2-04: TypeScript packages SHALL type-check, lint, test, and build.
- NFR-OC2-05: Python code SHALL pass Ruff, pytest, and length checks.
- NFR-OC2-06: Tests SHALL exercise the real binary, real config roots, real
  SQLite schemas, and real sockets where applicable.
- NFR-OC2-07: Tests SHALL cover V1/V2 isolation and prove V1 files remain
  unchanged.
- NFR-OC2-08: Tests SHALL NOT rely on the operator's live V1 or V2 state.
- NFR-OC2-09: Startup overhead beyond V2 boot SHALL be bounded and measurable.
- NFR-OC2-10: The wrapper SHALL stream output without buffering long-running
  sessions.
- NFR-OC2-11: Error messages SHALL name the failing component, path, and
  remediation.
- NFR-OC2-12: All new packages SHALL depend on exact-pinned published V2 plugin
  and client packages.
- NFR-OC2-13: No new code SHALL suppress lint, type, or test gates.
- NFR-OC2-14: Production code SHALL NOT contain debug probes or synthetic
  verification scripts.
- NFR-OC2-15: Documentation SHALL trace each requirement to specification
  sections, implementation packages, and tests.

---

## 6. Phased Delivery

### Phase 1: Wrapper and Sharding

- Pre-built V2 pin and binary probe.
- `oc2` launcher, isolation roots, config seeding, dispatch.
- Sharding, cross-shard resume, project reconciliation, rotation.
- Background jobs baseline.

### Phase 2: Routing and Multi-Client

- Owner lifecycle and registry.
- Router HTTP and SSE routing.
- Universal auto-attach for interactive, one-shot, continue, session, and fork.
- Multi-client status, prompt, permission, question, and interrupt.
- Portal proxy, presence, and process control.

### Phase 3: Auth Plugins and Provider Config

- V2 gateway auth plugin package.
- Device, PKCE, Anthropic client OAuth, and Grok engines.
- Provider config generation and login scripts.
- Gateway route and provider sync checks.

### Phase 4: Moderation

- V2 moderator plugin, TUI, CLI.
- Classifier, control policy, task alignment, path access, audit, replay.
- Installer, config migration from moderator template, verification.

### Phase 5: Full Parity

- TODO timer.
- Agent control bridge.
- Thinking effort and session variant handling.
- Background job parity.
- Portal full parity and VM parity.
- Installers, status, uninstall, documentation, live verification.

---

## 7. Acceptance Criteria

### Phase 1

- AC-OC2-1.1: `oc2 --version` reports the pinned V2 version.
- AC-OC2-1.2: `oc2` creates only files under `OC2_HOME` and never under V1
  roots.
- AC-OC2-1.3: Two repositories receive distinct shards; repeated use reuses one
  shard.
- AC-OC2-1.4: `--db`, pre-set `OPENCODE_DB`, and `--mono` follow the wrapper
  contract.
- AC-OC2-1.5: A session created in shard A resumes by ID from repository B.
- AC-OC2-1.6: Shard rotation backs up, verifies, and resets a shard.
- AC-OC2-1.7: `oc2 bg` starts, lists, logs, waits, cancels, and removes jobs.
- AC-OC2-1.8: `ocb` and all V1 files remain unchanged.

### Phase 2

- AC-OC2-2.1: One session has one owner; two sessions have two owners.
- AC-OC2-2.2: Closing a client leaves the owner alive.
- AC-OC2-2.3: Two clients receive identical native events.
- AC-OC2-2.4: Stop interrupts one session without stopping its owner.
- AC-OC2-2.5: Router aggregates status, permission, and question state.
- AC-OC2-2.6: Portal routes OC2 session traffic through the router.
- AC-OC2-2.7: Shared V2 server behavior does not create duplicate execution.

### Phase 3

- AC-OC2-3.1: Each gateway provider method appears in V2 auth selection.
- AC-OC2-3.2: Device, browser PKCE, Anthropic, and Grok flows complete in an
  isolated OC2 root.
- AC-OC2-3.3: Generated V2 config contains valid `plugins` and provider
  blocks.
- AC-OC2-3.4: V1 auth files and provider blocks remain unchanged.
- AC-OC2-3.5: Gateway refresh and provider sync tests remain green.

### Phase 4

- AC-OC2-4.1: Moderator observes V2 turns and produces equivalent decisions.
- AC-OC2-4.2: `--set-mod`, `--run-mod`, and `--run-mod-force` work with V2.
- AC-OC2-4.3: Path access, task alignment, replay, audit, and toasts work.
- AC-OC2-4.4: Moderator TUI registers in the V2 client config.
- AC-OC2-4.5: Installer verify, status, and uninstall work without touching V1.

### Phase 5

- AC-OC2-5.1: TODO timer updates elapsed values across TODO operations.
- AC-OC2-5.2: Agent control bridge handles ping, abort, close, and prompt.
- AC-OC2-5.3: Thinking effort applies to new and resumed sessions.
- AC-OC2-5.4: `--set-ctx` changes the requested session only, persists as
  requested, and fails when the session is busy.
- AC-OC2-5.5: Portal full parity and VM router path pass live tests.
- AC-OC2-5.6: All new package tests, lint, type-check, format, length, and
  targeted live tests pass.
- AC-OC2-5.7: No V1 data, config, plugin, or process is modified by any OC2
  command.

---

## 8. Traceability

| Area | Phase | Primary Implementation | Verification |
| --- | --- | --- | --- |
| Launcher and isolation | 1 | `workspace/scripts/bin/oc2`, `workspace/scripts/opencode2-wrapper.sh` | Shell and Python tests |
| Sharding | 1 | wrapper shard library, V2 SQL adapter, rotation script | SQLite fixture and live V2 tests |
| Background jobs | 1, 5 | `oc2-bg`, background CLI | Supervisor tests |
| Routing and multi-client | 2 | OC2 router and owner supervisor | Router unit and live tests |
| Portal | 2, 5 | WORKSPACE-PORTAL OC2 routes | Portal route and live tests |
| Gateway auth | 3 | `projects/WORKSPACE-GATEWAY/res/opencode2-plugin` | Bun unit and live auth tests |
| Provider config | 3 | gateway login and config generation scripts | Config fixture tests |
| Moderation | 4 | `workspace/opencode2/moderator` | TypeScript and live tests |
| TODO timer | 5 | `workspace/opencode2/todo-timer` | Plugin tests |
| Agent control bridge | 5 | `workspace/opencode2/agent-control-bridge` | Socket and live tests |
| Installers | 1-5 | `workspace/scripts/install-oc2-*` | Installer and drift tests |
