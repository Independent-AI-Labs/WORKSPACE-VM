# SPEC-OPENCODE2: OpenCode 2.x Wrapper and Full Feature Parity

**Document ID:** WS-SPEC-OPENCODE2-v1.0
**Date:** 2026-12-23
**Status:** Draft
**Requirements:** [REQ-OPENCODE2](../requirements/REQ-OPENCODE2.md)
**Related:** [SPEC-OPENCODE-SESSION-OWNERS](SPEC-OPENCODE-SESSION-OWNERS.md),
[SPEC-OPENCODE-MODERATOR](SPEC-OPENCODE-MODERATOR.md),
[SPEC-OPENCODE-TODO-TIMER](SPEC-OPENCODE-TODO-TIMER.md),
[SPEC-OPENCODE-AGENT-CONTROL-BRIDGE](SPEC-OPENCODE-AGENT-CONTROL-BRIDGE.md),
`workspace/scripts/opencode-wrapper.sh`

---

## 1. Overview

OC2 is a parallel OpenCode 2.x integration.

It targets the pre-built `@opencode/cli` package.

It does not modify OpenCode 1.x or `ocb`.

```text
oc2 ──► OC2 wrapper
         ├─► isolated config/state/data roots
         ├─► shard selection + project reconciliation
         ├─► plugin and installer wiring
         └─► OC2 router ──► per-session owners / V2 server API
                            ├─► TUI clients
                            ├─► one-shot run clients
                            └─► portal clients

Gateway auth plugin ──► V2 plugin loader
Moderator / timer / bridge ──► V2 plugin loader
```

### 1.1 V2 Integration Surface

The implementation SHALL use only public V2 contracts:

- `@opencode/cli` pre-built executable;
- V2 config schema and `plugins` entries;
- `@opencode/plugin` V2 plugin API;
- `@opencode/client` V2 server API;
- V2 global client config (`cli.json`);
- V2 SQLite schema and `OPENCODE_DB`;
- V2 server environment and authentication variables.

The implementation SHALL NOT depend on V1 plugin hooks or V1 server routes.

The implementation SHALL NOT rely on source patches.

---

## 2. Pinned Binary and Probe Contract

### 2.1 Package Pin

The workspace manifest SHALL pin `@opencode/cli` to one exact version.

The lockfile SHALL record the resolved integrity data.

The install step SHALL provide both binary names shipped by the package.

### 2.2 Binary Discovery

Resolution order is fixed and explicit:

1. `OC2_BINARY`, when set.
2. The workspace-provisioned `opencode2` executable for the pinned package.

No PATH probing and no `opencode` 1.x binary SHALL be used.

Missing binary SHALL fail with the install command and expected path.

### 2.3 Probe Checklist

Before Phase 1 merges, an isolated probe SHALL record:

- binary version and package name;
- config discovery order and config env variables;
- data, state, cache, and DB path env variables;
- `OPENCODE_DB` handling for relative and absolute values;
- server auth env variable behavior;
- CLI commands and flags for TUI, `attach`, `run`, `serve`, `agent`, model,
  session, continue, fork, variant, and prompt;
- plugin discovery and config entry format;
- TUI plugin registration in `cli.json`;
- shared server startup, reuse, and shutdown behavior;
- server API route list and event stream paths;
- SQLite table, column, and index definitions for sessions, messages, parts,
  projects, permissions, questions, and workspaces;
- project ID resolution inputs and storage.

The probe output SHALL be checked into a short reference document under
`docs/reference/` or embedded as test fixtures.

No implementation SHALL guess a flag, route, column, or env variable.

---

## 3. Isolation Contract

### 3.1 Root Layout

`OC2_HOME` is `${HOME}/.opencode2` unless set.

```text
$OC2_HOME/
  config/                 XDG_CONFIG_HOME for children
    opencode/             OPENCODE_CONFIG_DIR
  data/                   XDG_DATA_HOME for children
    opencode/             V2 data root, auth.json, shard DBs
  state/                  XDG_STATE_HOME for children
    opencode/             V2 state files
  cache/                  XDG_CACHE_HOME for children
  run/                    runtime registry and locks
  logs/                   wrapper and supervisor logs
```

`OC2_HOME` SHALL be owner-only (`0700`) and SHALL NOT resolve under any V1
root.

### 3.2 Child Environment

The wrapper SHALL export for every OC2 child:

```text
OC2_HOME
XDG_CONFIG_HOME=$OC2_HOME/config
XDG_DATA_HOME=$OC2_HOME/data
XDG_STATE_HOME=$OC2_HOME/state
XDG_CACHE_HOME=$OC2_HOME/cache
OPENCODE_CONFIG_DIR=$OC2_HOME/config/opencode
```

The wrapper SHALL also export the selected `OPENCODE_DB` when one is chosen.

The wrapper SHALL NOT export V1 config, data, plugin, database, or state paths.

`oc2 bg` jobs SHALL inherit these values and store job metadata under
`$OC2_HOME/run/bg`.

### 3.3 Isolation Guards

Every installer, wrapper, router, and portal resolver SHALL reject paths that
resolve under:

- `$XDG_CONFIG_HOME/opencode` when that is the V1 root;
- `$XDG_DATA_HOME/opencode` when that is the V1 root;
- `$XDG_STATE_HOME/opencode` when that is the V1 root;
- V1 plugin symlink targets.

The wrapper SHALL reject a world-writable or foreign-owned `OC2_HOME`.

---

## 4. Launcher and Wrapper

### 4.1 Files

| Path | Purpose |
| --- | --- |
| `workspace/scripts/bin/oc2` | User entrypoint. |
| `workspace/scripts/bin/oc2-bg` | Background job entrypoint. |
| `workspace/scripts/opencode2-wrapper.sh` | Shared wrapper library. |
| `workspace/scripts/opencode2-shard.sh` | Shard selection and reconciliation. |
| `workspace/scripts/opencode2-thinking.sh` | Variant selection. |
| `workspace/scripts/opencode2-mod.sh` | Moderator CLI dispatch. |
| `workspace/scripts/opencode2-router.sh` | Router helper. |
| `workspace/scripts/opencode-context.sh` | `--set-ctx`, shared with `oc`. |
| `workspace/scripts/rotate-oc2-shard.sh` | Shard backup and reset. |

Files SHALL remain under 512 lines. Large logic moves into tested libraries or
Node/Python helpers.

### 4.2 Startup Sequence

`oc2` performs:

1. Resolve workspace root from `pyproject.toml`.
2. Resolve the pre-built binary.
3. Handle `--help` and `--version`.
4. Parse `--mono`, `--db`, `--agent`, `--set-ctx`, `--persist`, `--set-mod`,
   `--run-mod`, `--run-mod-force`, and `--`.
5. Load `<workspace>/.env` with `allexport`.
6. Create and verify `OC2_HOME`.
7. Seed or preserve config files.
8. Select DB.
9. Apply context override.
10. Apply variant selection.
11. Dispatch through the router or direct command path.

### 4.3 Seeded Files

`oc2` seeds these files into `$OC2_HOME/config/opencode`:

| File | Behavior |
| --- | --- |
| `opencode.jsonc` | Create if absent from the V2 workspace template. |
| `system-instruction.md` | Create if absent from the template. |
| `agents/answer.md` | Refresh from workspace template. |
| `workspace-environment.md` | Refresh from welcome source or default. |

Operator-authored `opencode.jsonc` SHALL be preserved.

The V2 template SHALL express tool disablement, agent colors, permission
denials, subagent depth, Exa enablement, and bash timeout using fields proven
by the probe.

`OPENCODE_CONFIG_CONTENT` SHALL only carry a schema-valid V2 fragment.

### 4.4 Context Override

`--set-ctx <provider>/<model> <size>` SHALL:

- validate the size as a positive integer;
- resolve provider by key then configured name;
- resolve model by key then configured name;
- reject unknown or ambiguous matches with candidate lists;
- require an existing model limit output;
- build a V2-valid override preserving required sibling limit fields;
- apply it to one session through the router, as SPEC-OPENCODE-SESSION-OWNERS
  section 2.6 describes;
- write a backup before persistence.

The persisted update SHALL be atomic through a temporary file and rename.

### 4.5 Dispatch

The wrapper SHALL preserve these V2 dispatch classes:

| Invocation | Action |
| --- | --- |
| Interactive TUI | Attach to the OC2 router for the selected DB. |
| One-shot task | Run through the router with translated flags. |
| `run ...` | Route through the router unless explicit `--attach`. |
| `--` command | Execute the V2 command directly. |
| `--run-mod` | Apply the saved decision over HTTP, then attach to the session. |
| Help/version | Direct V2 output. |
| Explicit `serve` | Direct operator command. |

Flag translation SHALL be a single table validated against the probe report.

Unknown wrapper flags SHALL pass through. A V2 rejection SHALL surface V2's
message unchanged.

---

## 5. Sharding Specification

### 5.1 Name Derivation

For invocation directory `PWD`:

1. Run `git rev-parse --show-toplevel` without suppressing stderr.
2. Resolve the returned path with `realpath`.
3. Compute `sha256` of the path bytes and take 16 lowercase hex characters.
4. Set `OPENCODE_DB=shard-<hash>.db`.

Derivation runs only when all are true:

- `OPENCODE_DB` is unset;
- no `--db` flag;
- no `--mono` flag;
- no resolved `ses_*` owner database.

### 5.2 Registry

`$OC2_HOME/data/opencode/shards.tsv` stores one line per shard:

```text
<hash>\t<absolute-git-root>\n
```

Append occurs only when the hash is absent. Concurrent appends SHALL use a
lock or exclusive append with duplicate checking.

### 5.3 Database Location

V2 receives the selected value through `OPENCODE_DB`.

Relative names resolve inside the OC2 V2 data root because of exported
`XDG_DATA_HOME`.

Absolute `--db` paths SHALL be rejected unless they resolve inside the OC2 data
root and pass the isolation guard.

### 5.4 V2 Schema Adapter

All SQL SHALL live in one adapter module.

The adapter SHALL declaratively map:

| Operation | Required behavior |
| --- | --- |
| Session exists | Count matching session ID in V2 session table. |
| Latest session | Newest top-level session by V2 update timestamp. |
| Session model | Read V2 stored model/provider fields. |
| Set variant | Update V2 session model state through the probe-verified field. |
| List DB candidates | Enumerate `*.db` under the OC2 data root. |
| Project count | Count V2 project records for a worktree. |
| Project reconcile | Repoint V2 references and drop superseded project rows. |
| Schema detect | Confirm V2 tables before any write. |

The adapter SHALL query the pinned binary's schema.

The adapter SHALL NEVER reference V1 `session`, `message`, `part`, or
`permission` tables in the V2 path.

The adapter SHALL run read checks read-only.

The adapter SHALL use bounded SQLite busy timeouts.

Reconciliation SHALL be one immediate transaction.

Reconciliation failure SHALL emit a warning and SHALL leave launch operational.

### 5.5 Cross-Shard Resume

When a `ses_*` value appears in arguments:

1. Enumerate `*.db` under the OC2 V2 data root.
2. Skip files without the V2 session table.
3. Query exact session ownership.
4. On one match, export that database.
5. On none, derive the repository shard.
6. On multiple matches, fail with the matching filenames.

### 5.6 Rotation

`rotate-oc2-shard.sh` accepts:

```text
--repo-root PATH
--backup-dir PATH
--db NAME
```

Defaults:

- repo root from git toplevel;
- backup dir `/mnt/ws-backup`;
- derived shard from repo root.

Steps:

1. Verify `sqlite3`, `fuser`, and `sha256sum`.
2. Resolve the source shard under the OC2 data root.
3. Refuse when `fuser` reports the shard open.
4. Create a temporary backup under the backup destination.
5. Run SQLite online backup.
6. Run `PRAGMA integrity_check`.
7. Rename backup to final timestamped name.
8. Set backup mode `0600`.
9. Remove source plus `-wal`, `-shm`, and `-journal`.
10. Recreate an empty V2 database by initializing through V2 or a schema-valid
    empty file verified by V2 startup.
11. Set source mode `0600`.

A failed backup SHALL leave the source untouched.

A failed re-creation SHALL retain the verified backup and report both paths.

### 5.7 Shared Server Safety

V2 may run one shared background server per user.

Before any session launch, OC2 SHALL ensure the server target matches the
selected `OPENCODE_DB` and OC2 roots.

If the V2 server can serve only one DB per process, OC2 SHALL use a dedicated
server or per-DB router instance.

OC2 SHALL NOT send a request for shard A to a server bound to shard B.

The router discovery key SHALL include `db` and `OC2_HOME`.

---

## 6. Routing and Multi-Client Specification

### 6.1 Components

| Component | Process | Owns |
| --- | --- | --- |
| Router | Detached loopback HTTP/SSE server | Routing, aggregation, registry, fanout. |
| Control server | V2 server per DB | Stateless routes and session list reads. |
| Owner | V2 server or session execution process | Exactly one session's work. |
| Client | TUI, run, portal | User interaction only. |

The pinned V2 server contract determines whether an owner is a dedicated
`serve` process or a session-scoped execution process. Isolation and
single-writer guarantees are mandatory in either case.

### 6.2 Registry

Runtime root:

```text
$OC2_HOME/run/router/
```

Modes: directory `0700`, files `0600`.

| File | Content |
| --- | --- |
| `routers.json` | Map `source:db` to router PID, port, start time, and cwd. |
| `<db>.owners.json` | Map session ID to owner PID, endpoint, directory, start time. |
| `<db>.servers.json` | The control server and the servers that are still starting. |
| `<db>.requests.json` | Prompt request ID to owner map when needed for recovery. |

Writes use a temporary file in the same directory and atomic rename.

Startup locks are Linux abstract sockets named after the registry path. The
kernel allows one holder and frees the lock when that process dies. No lock file
exists, so no start can misjudge one as stale. All databases share the router
lock because they share `routers.json`. Each session has its own owner lock.

Startup verifies PID liveness, process identity, and V2 health.

An entry is stale only when its process is gone or its PID runs another command.
Stale entries are removed. A live router that does not answer in 15 seconds
causes an error and is not replaced.

Silent servers, slow starts, failed starts and crashed routers follow
[SPEC-OPENCODE-SESSION-OWNERS](SPEC-OPENCODE-SESSION-OWNERS.md), sections 3.2 and
4.1. The limits are `OC2_ROUTER_STUCK_MS` and `OC2_ROUTER_START_WAIT_MS`. The 503
body carries the reason in `error`.

### 6.3 Router Discovery

`oc2 router ensure --db <db>`:

1. Acquire the router lock.
2. Read `routers.json`.
3. Verify existing PID and health.
4. Allocate a free loopback port when absent.
5. Spawn detached router with OC2 roots and selected DB.
6. Wait for health with timeout.
7. Write registry atomically.
8. Release lock and print URL.

The wrapper and portal use this helper.

The VM helper runs inside the VM through the existing tunnel/exec channel.

### 6.4 Session Extraction and Routes

Route extraction SHALL cover the V2 paths verified by the probe.

Required groups:

- session create, get, list, delete, fork, move;
- message list, get, send, prompt, prompt async;
- interrupt, abort, stop;
- permission list and reply;
- question list and reply/reject;
- model and agent switch;
- status;
- global and scoped event streams.

Path and body extraction SHALL prefer explicit path IDs.

Request-ID routes SHALL resolve through the owner map.

Session creation SHALL ask the supervisor to start an owner when the resulting
session can execute work.

### 6.5 Route Targets

| Route class | Target |
| --- | --- |
| Session-scoped command or mutation | Owner. |
| Session history and list read | Control server or shared DB. |
| Session creation | Control/server create, then owner ensure. |
| Aggregated status and lists | Merge over live owners and control. |
| Global events | Merged SSE fanout. |
| Scoped events | Owner stream plus directory filter. |
| Stateless config/model/provider routes | Control server. |

Subagent sessions share the owner of their top-level session.

Reads and deletes go to the control server when the session has no owner.

A server is healthy when `GET /api/info` returns its own PID. OpenCode 2 answers
unknown routes with a 200 HTML page, so a status code alone proves nothing. A new
server is used only after `GET /api/plugin` lists plugins. Before that it reports
a wrong default model.

Aggregation deduplicates by ID. Live owner data wins over control data.

Router errors return bounded JSON with a timeout. No request SHALL hang on a
missing owner.

### 6.6 Event Fanout

- One upstream event stream per live owner.
- One control event stream for non-session events.
- One downstream response per client.
- One connected frame per client.
- Suppress upstream duplicate connected and heartbeat frames.
- Emit router heartbeat every 10 seconds.
- Forward every other frame unchanged in receive order.
- Preserve `directory` and payload fields.
- Do not synthesize message, status, or prompt events.
- Dynamically attach and detach owner streams.
- Reconnect upstream with bounded backoff.
- Remove a dead owner from live status.

### 6.7 Lifecycle

Ensure owner:

1. Acquire per-session lock.
2. Re-read registry.
3. Reuse when PID, identity, and health pass.
4. Remove stale entry.
5. Allocate loopback port or owner handle.
6. Start with OC2 roots, selected DB, and directory.
7. Wait for health.
8. Write registry.
9. Attach upstream event stream.
10. Release lock.

Stop/interrupt targets the owner session API and leaves the owner alive.

Delete/close stops the owner with SIGTERM then SIGKILL after timeout.

Idle reap requires all of these:

- no request in flight, and none for 30 minutes (`OC2_OWNER_IDLE_MS`);
- an owner age of at least 2 minutes (`OC2_OWNER_MIN_LIFETIME_MS`);
- an empty `GET /api/session/active` and no running background job.

A failed check counts as busy. Open event streams do not count, because every
client holds one for all sessions. The next prompt starts a new owner.

`POST /__oc2/restart?session=<sid>` restarts the owner of one idle session. It
answers 409 when the session is busy, by the same work check as idle reap.
`GET /__oc2/owners` reports `canRestart: true` on routers that support it.
`make oc-restart` uses both; see SPEC-OPENCODE-SESSION-OWNERS section 6.4.

Halt on an owner terminates only that owner tree.

Halt on router/control requires explicit shared-infrastructure confirmation.

### 6.8 Auto-Attach

All session-starting and session-resuming `oc2` paths SHALL route through the
router:

- interactive TUI;
- `--continue`;
- `--session`;
- `--fork`;
- one-shot task;
- `run`;
- direct `-- run`;
- `--run-mod`.

The wrapper SHALL translate and forward session, model, agent, prompt,
permission, auto-approval, and variant flags using the probe-verified V2 CLI.

Explicit `--attach` SHALL bypass automatic rewrite.

### 6.9 Portal

Portal resolves the OC2 router by `(source, db)`.

Portal proxy forwards HTTP and SSE to the router.

Stop uses native V2 interrupt.

Presence uses router owner and client metadata plus process scan.

Active state comes from live owner status. Historical transcript rows are excluded.

Process control marks router/control as infrastructure and owners as session
processes.

V1 portal routes and index records remain separate from OC2 records.

VM access reuses the existing VM tunnel.

---

## 7. Gateway Auth Plugin and Provider Setup Specification

### 7.1 Package Layout

```text
projects/WORKSPACE-GATEWAY/res/opencode2-plugin/
  package.json
  index.js
  tsconfig.json
  src/
    index.ts
    gateway.ts
    anthropic.ts
    grok.ts
  tests/
    auth.test.mjs
    anthropic.test.mjs
    grok.test.mjs
  scripts/test.sh
```

`projects/WORKSPACE-GATEWAY/res/scripts/access/oc2-provider-config.mjs`
generates provider config.

`projects/WORKSPACE-GATEWAY/res/scripts/access/opencode2-provider-login.sh`
is the OC2 login helper.

`projects/WORKSPACE-GATEWAY/res/scripts/access/install-oc2-gateway-auth`
installs the plugin release into OC2 roots.

The package SHALL use the published V2 plugin package and client package.

It SHALL NOT import workspace source packages or `projects/opencode` files.

### 7.2 Gateway Provider Catalog and Setup

OC2 consumes the existing WORKSPACE-GATEWAY provider-sync contract. It SHALL
not create a second provider catalog.

Gateway service prerequisites:

- `WORKSPACE-GATEWAY` stack reachable at `http://localhost:9080` by default;
- provider-sync route `gateway-provider-sync` serving `/gateway/providers*`;
- gateway provider definitions in `projects/WORKSPACE-GATEWAY/conf/providers/*.yaml`;
- `curl` and `jq` available for shell setup scripts;
- `npm` and `node` available for the V2 plugin package and config generator.

Canonical gateway setup commands:

```bash
# Refresh gateway-side provider/model catalog
make sync-models

# Install every gateway provider into V1 opencode config
make setup-providers

# Install every gateway provider with key/OAuth prompts
make setup-providers REQUIRE_AUTH=1

# Install one provider and require auth
bash res/scripts/access/opencode-provider-login.sh \
  --provider-id workspace-gw-zai-api-key --require-auth
```

OC2 equivalents SHALL use the same gateway endpoints and provider definitions
but target OC2 roots and V2 config:

```bash
POST <gateway>/gateway/providers/sync
GET  <gateway>/gateway/providers
GET  <gateway>/gateway/providers/<id>/opencode
```

Canonical provider IDs in the current catalog:

- `workspace-gw-opencode-go-virtual-key`
- `workspace-gw-opencode-go-api-key`
- `workspace-gw-opencode-zen-api-key`
- `workspace-gw-llamafile-no-auth`
- `workspace-gw-kimi-device-oauth`
- `workspace-gw-kimi-virtual-key`
- `workspace-gw-kimi-api-key`
- `workspace-gw-zai-api-key`
- `workspace-gw-anthropic-api-key`
- `workspace-gw-anthropic-coding-plan-passthrough`
- `workspace-gw-grok-passthrough`
- `workspace-gw-openai-device-oauth`
- `workspace-gw-alibaba-token-plan-passthrough`
- `workspace-gw-alibaba-token-plan-cn-passthrough`

Provider auth types:

- `oauth`: gateway-executed device or browser OAuth for methods with routes;
- `api_key`: provider key supplied by the client;
- `virtual_key`: gateway virtual key (`vgw-*`) supplied as the provider key;
- `none`: no credential;
- `passthrough`: provider client supplies its own credential; gateway relays.

Client-authenticated subscription providers (`workspace-gw-anthropic-coding-plan-passthrough`,
`workspace-gw-grok-passthrough`) SHALL keep OAuth credentials inside the V2
client. The gateway SHALL remain a proxy for those routes.

### 7.3 Plugin Registration and Metadata Contract

The V2 plugin SHALL default-export a definition with stable ID
`workspace-gateway-oc2-auth` via the V2 plugin define helper.

Plugin options SHALL carry:

- `gateway`: gateway base URL. `WORKSPACE_GATEWAY_URL` applies when the option is
  absent, then `http://localhost:9080`;
- `provider`: gateway provider ID;
- optional timeout and diagnostics fields.

Every OC2 command SHALL resolve the gateway URL consistently. The plugin SHALL
fail setup when `provider` is missing or the provider advertises no auth
methods.

At setup, the plugin SHALL fetch:

```text
GET <gateway>/gateway/providers/<provider>/opencode
```

The response shape SHALL be treated as authoritative:

```json
{
  "provider_id": "workspace-gw-kimi-device-oauth",
  "provider": {
    "name": "Workspace GW (Kimi Device OAuth)",
    "npm": "@ai-sdk/openai-compatible",
    "options": {
      "baseURL": "http://localhost:9080/kimi",
      "headers": { "X-Tenant-ID": "default", "X-User-ID": "agent" }
    },
    "models": {}
  },
  "auth_type": "oauth",
  "auth_route": "/kimi/auth",
  "auth_methods": [
    { "id": "kimi-device-oauth", "flow": "device_authorization", "route": "/kimi/auth" }
  ],
  "oc2": {
    "config_version": 2,
    "plugin_id": "workspace-gateway-oc2-auth",
    "plugin_entry": {
      "package": "workspace-gateway-oc2-auth",
      "options": { "provider": "workspace-gw-kimi-device-oauth", "gateway": "http://localhost:9080" }
    }
  }
}
```

The `oc2` block is additive gateway metadata. OC2 setup SHALL validate
`config_version`, `plugin_id`, and `plugin_entry.options.provider` before
writing config.

`auth_methods` entries SHALL support:

- `id`: stable method ID;
- `flow`: `device_authorization`, `authorization_code_pkce`, or `client_oauth`;
- `label`: optional display label;
- `route`: required for gateway-executed flows, optional or absent for
  `client_oauth`;
- `engine`: optional client engine selector for `client_oauth`; `grok` selects
  the Grok engine and omission selects the Anthropic engine.

The plugin SHALL register one V2 auth method per `auth_methods` entry. For
client engines it SHALL also register method ID `oauth` as an alias,
because V2 imports V1 `auth.json` OAuth records with `methodID: "oauth"`; the
alias SHALL use the same authorize/refresh handler. A route-less `client_oauth`
method SHALL NOT require a gateway auth route.

The plugin SHALL return V2 credential-shaped values. For gateway-executed
flows it SHALL preserve gateway-issued access and refresh credentials and SHALL
not contact upstream OAuth endpoints directly.

### 7.4 Flows

| Flow | Owner | Behavior |
| --- | --- | --- |
| `device_authorization` | Gateway | `POST <route>/device`; poll `POST <route>/device/poll`; return gateway credentials. |
| `authorization_code_pkce` | Gateway | `POST <route>/browser`; loopback callback on port 1455; validate state; `POST <route>/browser/callback`. |
| `client_oauth` | Client plugin engine | Run client-side OAuth directly; return client credential to V2. |

Gateway-executed OAuth flows SHALL use only the method route from gateway
metadata. They SHALL never call upstream OAuth endpoints directly.

Device polling rules:

- HTTP 202 with `authorization_pending` is intermediate;
- `slow_down` increases the interval by 5 seconds;
- `access_denied`/`authorization_denied` fails immediately;
- `expired_token` fails as expired;
- timeout uses method `expires_in`, or 900 seconds when absent;
- failures SHALL include provider, method, and gateway route context.

The gateway retains refresh tokens and refresh responsibility for
gateway-executed flows.

### 7.5 Client Engines

Engines are selected only by gateway metadata.

Anthropic engine (`client_oauth` with no `engine`):

- performs Claude Pro/Max authorization-code PKCE OAuth directly against
  Anthropic;
- accepts pasted callback URL, hash, or query code/state;
- writes V2 OAuth credentials under the gateway provider ID;
- refreshes through Anthropic's token endpoint under the gateway provider ID;
- appends `beta=true` to `/v1/messages` paths, injects OAuth headers and
  required betas, sanitizes OpenCode identity text, adds Claude Code identity
  and billing headers, and prefixes tool names;
- keeps `baseURL` from generated provider config (gateway route).

Grok engine (`client_oauth` with `engine: grok`):

- performs xAI browser PKCE OAuth on loopback `127.0.0.1:56121/callback`;
- also supports headless device authorization;
- refreshes through xAI's token endpoint under the gateway provider ID;
- injects bearer token and user agent on provider requests;
- keeps `baseURL` from generated provider config (gateway `/grok` route).

Client engines SHALL NOT call gateway auth endpoints and SHALL NOT write a
gateway credential.

### 7.6 Provider Config Generation

A generator SHALL read gateway provider metadata and write V2-native config:

```json
{
  "plugins": [
    { "package": "/abs/path/oc2home/config/opencode/plugins/gateway-auth", "options": { "provider": "id", "gateway": "url" } }
  ],
  "provider": {
    "id": { "name": "...", "npm": "...", "options": { "baseURL": "gateway route", "headers": {} }, "models": {} }
  }
}
```

Generation SHALL:

- target `$OC2_HOME/config/opencode/opencode.jsonc` by default;
- reject any target outside `$OC2_HOME` or resolving under V1 roots;
- produce V2 `plugins` entries. V1 tuple entries are invalid;
- fetch `GET /gateway/providers/<id>/opencode` and validate `provider_id`,
  `provider`, `oc2.config_version == 2`,
  `oc2.plugin_id == "workspace-gateway-oc2-auth"`, matching
  `oc2.plugin_entry.options.provider`, and HTTP(S) gateway URL;
- write the `provider` block verbatim from gateway metadata;
- write plugin `options` from `oc2.plugin_entry.options`;
- point plugin `package` at the installed
  `$OC2_HOME/config/opencode/plugins/gateway-auth` directory (or explicit
  `--plugin-package`) whose root has `index.js`;
- support `--provider-id`, `--all`, `--gateway`, `--oc2-home`,
  `--config-file`, `--plugin-package`, and `--sync`;
- discover sorted provider IDs from `GET /gateway/providers` for `--all`;
- call `POST /gateway/providers/sync` for `--sync` and treat 200/202 as success;
- reject conflicting non-empty `config.json` or `opencode.json` siblings unless
  `--config-file` was passed explicitly;
- preserve unrelated `provider`, `plugins`, `instructions`, `agent`,
  `permission`, and top-level fields;
- keep at most one plugin entry per provider, replacing the prior entry for
  that provider; remove the entry and emit none when the provider advertises
  no auth methods;
- strip JSONC comments only for parsing and rewrite valid JSON;
- be idempotent;
- validate JSON and schema shape;
- keep a `.bak` backup before rewrite;
- write owner-only files (`0600`) under owner-only directories (`0700`);
- leave the existing config unchanged when any provider fetch or validation
  fails; `--all` is all-or-nothing per invocation.

Provider config SHALL NOT be regenerated automatically by `gw-start` or
`gw-restart`; setup remains an explicit operator step.

### 7.7 Login and Setup Scripts

OC2 login helpers SHALL target OC2 roots and mirror the V1 provider-login
contract:

- `--provider-id ID` installs one provider;
- `--all` installs every provider returned by `GET /gateway/providers`;
- `--require-auth` prompts for API/virtual keys or runs device OAuth; default
  is config-only;
- `--gateway URL`; when absent, `WORKSPACE_GATEWAY_URL` or
  `http://localhost:9080` and must be HTTP(S);
- `--oc2-home PATH`; when absent, `OC2_HOME` or `${HOME}/.opencode2`;
- `--session ID` labels OAuth sessions;
- `--config-file PATH`; when absent,
  `$OC2_HOME/config/opencode/opencode.jsonc`;
- `--auth-file PATH`; when absent,
  `$OC2_HOME/data/opencode/auth.json`;
- `--sync` refreshes the gateway catalog through `POST /gateway/providers/sync`
  before setup;
- `--no-browser`, `--no-prompt`, and `--device-timeout SEC` preserve V1
  behavior.

Setup flow:

1. Validate required tools and gateway URL.
2. If `--sync` is set, call `POST /gateway/providers/sync`; accept 200/202 and
   fail on 503.
3. Generate config through the OC2 generator, which reads and validates the
   provider block from `GET /gateway/providers/<id>/opencode`.
4. For `oauth` with a `device_authorization` method and `--require-auth`, run
   the device flow through the method route and write the OC2 OAuth credential.
   For browser PKCE or route-less `client_oauth`, do not host a callback server
   in shell; keep the generated plugin entry and report the native
   `oc2 auth login` next step.
5. For `api_key` and `virtual_key`, prompt for or accept the key unless
   `--no-prompt`; do not write auth in config-only mode.
6. For `none` and `passthrough`, write config without requiring an OC2
   credential.
7. For `client_oauth`, register the correct client engine and write no gateway
   auth entry; never call gateway auth endpoints.
8. Write only `$OC2_HOME/config/opencode/opencode.jsonc`; reject conflicting
   non-empty `config.json` or `opencode.json` siblings unless
   `--config-file` was passed explicitly.
9. Write OC2 credentials under `$OC2_HOME/data/opencode/auth.json` with mode
   `0600` for API/virtual keys and gateway device OAuth.
10. Preserve unrelated config and report provider, method, and gateway route
    on failure.

The setup helper SHALL NOT host an OAuth callback server in shell. Browser
callbacks are owned by the V2 engine or plugin.

Gateway setup SHALL NOT modify V1 `auth.json`, V1 provider blocks, or V1
plugin entries.

### 7.8 Gateway Setup Acceptance Matrix

| Case | Expected |
| --- | --- |
| Gateway down | Fail closed with connectivity error; no config write |
| Missing provider ID | Fail with provider ID in error |
| Malformed `/opencode` block | Fail with provider and route context; no config write |
| Missing/invalid `oc2` metadata | Fail with provider and endpoint context; no config write |
| `--sync` returns 200/202 | Continue setup; 503 fails without config write |
| `--all` provider failure | Leave existing config unchanged |
| OAuth device flow | Poll 202 pending, honor slow_down, return credential |
| OAuth browser flow | No shell callback server; report native `oc2 auth login` |
| API-key provider | Write provider block and OC2 auth entry under `--require-auth` |
| Virtual-key provider | Write provider block and OC2 auth entry under `--require-auth` |
| Passthrough provider | Write provider block; no OC2 credential required |
| Client OAuth provider | Register Anthropic or Grok engine; no gateway credential |
| Route-less `client_oauth` | Accepted; no route or gateway auth call required |
| Existing config | Preserve unrelated providers, models, plugins, and top-level fields |
| Conflicting sibling config | Refuse write unless `--config-file` explicit |
| Repeated setup | Idempotent; one plugin entry per provider with auth methods; none when auth methods are absent; backup before rewrite |
| V1 roots | No V1 config, auth, or DB path modified |

---

## 8. Moderator Specification

### 8.1 Package Layout

```text
workspace/opencode2/moderator/
  package.json
  src/
    plugin.ts
    tui.ts
    cli.ts
    state.ts
    classifier.ts
    context.ts
    policy.ts
    task-alignment.ts
    path-access.ts
    audit.ts
    replay.ts
    ...
  dist/
  tests/
```

The package SHALL use the published V2 plugin package and V2 client package.

It SHALL NOT import V1 plugin packages.

### 8.2 Feature Parity Matrix

| V1 Feature | V2 Requirement |
| --- | --- |
| Busy/idle observation | Subscribe through V2 session/event APIs. |
| Response eligibility | Preserve eligibility checks and exclusions. |
| Context selection | Rebuild from V2 message and part schemas. |
| Classifier | Preserve selector order, failover, timeout, verdict tool. |
| Status/continuation messages | Use V2 prompt/message mutation API. |
| User-note injection | Preserve single-owner injection. |
| Path access moderation | Preserve safe-directory policy and approval flow. |
| Task alignment | Preserve no-progress and TODO outcomes. |
| Compaction and blockers | Preserve control policy and trace. |
| Toast feedback | Use V2 TUI notification API. |
| Sidebar session ID | Register through V2 client config. |
| Audit | Store under OC2 state root with schema version. |
| Replay | Preserve revert, recompute, and continuation. |
| `--set-mod` | Write OC2 moderator model config. |
| `--run-mod` | Apply the saved decision again. No model is asked. |
| `--run-mod-force` | Judge last response and write new ruling. |

### 8.3 V2 Event Mapping

Each V1 hook maps to one explicit V2 subscription or transform:

- assistant completion -> V2 session event subscription;
- turn idle/busy -> V2 session status subscription;
- context load -> V2 message read API or store query;
- user cancel -> V2 interrupt event;
- compaction -> V2 compaction event or message marker;
- TOCTOU-safe injection -> V2 message or prompt transform.

The mapping SHALL be documented in code constants or a small mapping table.

No V1 named hook SHALL be passed to the V2 loader.

### 8.4 State and Audit

State root:

```text
$OC2_HOME/state/opencode/moderator/
```

Contents:

- `config.json`;
- `models.json` for migrated model selection;
- `safe-directories.yaml`;
- `audit/<db>/<session>.jsonl`;
- `replay/<db>/<session>.json`.

Files are owner-only. Writes are atomic.

Prompt and response bodies SHALL stay in audit files only.

Logs SHALL record session ID, decision class, selector, timing, and error.

### 8.5 TUI Registration

The installer SHALL register the moderator TUI entry in the global V2 client
config (`cli.json`) under the OC2 config root.

It SHALL NOT read or write V1 `tui.json`.

The installer SHALL migrate its own prior OC2 entry idempotently.

### 8.6 CLI

`oc2 --set-mod <list>` SHALL update the OC2 moderator model list.

`oc2 --run-mod [ses_ID]` SHALL apply the saved decision through the OC2 router
and then attach. It SHALL fail when no decision is saved.

`oc2 --run-mod-force [ses_ID]` SHALL ask the model for a new ruling, apply it, and
then attach.

Both run as HTTP calls, so they reach servers that are already running. Both SHALL
refuse a session that is still running.

Argument validation SHALL match V1 behavior.

### 8.7 Context Selection

`src/context.ts` builds the classifier input from `session.get` and
`session.context`. The plugin and the CLI use the same code. Raw messages SHALL
NOT be sent to the classifier.

The input contains, in order:

- the latest assistant text of the current turn, which is judged;
- earlier assistant text of the turn;
- every tool call of the turn with status, input, output, and error;
- user requests, attached files, and user shell runs;
- user decisions: question answers, dismissed questions, and declined calls;
- requests and decisions of every parent session;
- the latest compaction summary;
- the last five moderator messages, labelled as not from the user;
- the working directory.

A turn starts at the latest message the user wrote. Moderator messages never
start a turn.
Messages at or after a staged revert are left out. A turn with no assistant
message is not judged. One assistant message is judged once.

`session.context` holds only messages after the last compaction. Earlier
requests are therefore known only through the summary.

OpenCode reports a refusal with user feedback and a denial by a rule with a
custom reason as the same error type. Both are listed as refused by the user or a
rule. A plain rule denial is not a user decision.

Every section has a fixed share of `limits.contextTokens`, keeps its newest
entries, and states how many older entries were omitted.

### 8.8 Moderation Safety

Moderation SHALL NOT mutate another session.

Moderation failures SHALL log and continue the host session.

Path access denial SHALL return a structured reason to the model.

All decisions SHALL be replayable from audit plus session state.

---

## 9. TODO Timer Specification

### 9.1 Package

```text
workspace/opencode2/todo-timer/
  package.json
  src/
    plugin.ts
    timer.ts
    format.ts
  dist/
  tests/
```

### 9.2 Behavior

The plugin subscribes to V2 TODO tool execution and TODO update events.

It tracks start and completion timestamps per TODO ID.

It updates rendered TODO content at minute boundaries.

It preserves item text and status while appending elapsed time.

It stores state under the plugin storage or OC2 state root, scoped by session.

It clears state when TODO list resets, session ends, or plugin unloads.

A timer failure SHALL leave the TODO update valid.

### 9.3 Format

Elapsed value format matches V1 output:

```text
(1m)
(2h 5m)
```

Existing elapsed suffixes are replaced.

---

## 10. Agent Control Bridge Specification

### 10.1 Package

```text
workspace/opencode2/agent-control-bridge/
  package.json
  src/
    plugin.ts
    protocol.ts
    socket-server.ts
    process-info.ts
  dist/
  tests/
```

### 10.2 Endpoint

Socket directory:

```text
$OC2_HOME/run/agent-control-bridge/
```

Mode `0700`. Socket mode `0600`.

One listener serves the OC2 instance. Process-shared ownership uses an atomic
lock and PID identity check.

### 10.3 Protocol

Framed JSON messages with bounded length.

Operations:

- `ping`: return plugin ID, PID, instance, and version.
- `abort`: interrupt the target session through V2 API.
- `close`: stop the target owner in order.
- `prompt`: route a portal prompt through V2 API.

Responses are one terminal response per request.

Invalid JSON, unknown operation, and oversized frames return bounded errors.

### 10.4 Validation

Target PIDs are checked against live process identity, user, and process tree.

Abort and close target one session only.

The bridge SHALL use V2 APIs and SHALL NOT synthesize events.

---

## 11. Thinking Effort and Context Specification

### 11.1 Variant Selection

`OC_THINKING_EFFORT` is `low` unless set.

Order:

- requested value when model defines it;
- minimum of `minimal`, `low`, `medium`, `high`, `max`, `xhigh`;
- never `off` or `none`.

### 11.2 V2 Application

The wrapper SHALL apply variants through the V2-proven mechanism recorded by the
probe.

It SHALL NOT write V1 `state/opencode/model.json` or V1 `session` rows.

New sessions SHALL get the chosen variant.

Resumed sessions SHALL get the chosen variant through the V2 API.

`workspace/opencode2/router/oc2-effort.mjs` does this. One-shot runs get
`--model provider/model#variant`. The TUI has no model or agent flag, so the wrapper
creates or updates the session first and opens it with `--session`.

The wrapper SHALL pass a variant flag on one-shot runs when supported and when
the user did not pass one.

### 11.3 Context Override

`--set-ctx` sets the model context limit of one session.

`--persist` writes the config atomically with a backup.

Missing models or variants warn and do not block launch.

---

## 12. Background Jobs Specification

### 12.1 Commands

```text
oc2 bg start [--agent NAME] [--db NAME|--db=NAME] "--" <task...>
oc2 bg list
oc2 bg status <id>
oc2 bg logs <id> [--follow]
oc2 bg wait <id>
oc2 bg cancel <id>
oc2 bg rm <id>
```

### 12.2 State

```text
$OC2_HOME/run/bg/
  <id>.json
  <id>.log
  <id>.pid
```

State records:

- id;
- worker PID and process group;
- argv;
- cwd;
- db;
- start and end timestamps;
- exit code;
- log path.

Writes are atomic.

`cancel` signals the recorded process group only.

`rm` removes terminated job state only.

Jobs SHALL inherit OC2 roots and use `oc2` as their entrypoint.

---

## 13. Portal Specification

### 13.1 Route Resolution

Portal server records SHALL key OC2 targets by source and OC2 DB.

V2 and V1 records SHALL carry a generation marker.

Portal proxy SHALL choose OC2 router or V1 control path by marker.

### 13.2 Session State

Presence combines:

- router owner map;
- attached client count;
- process scan for TUI and portal clients;
- live owner status map.

Historical transcript records without a live owner SHALL map to `interrupted`
or `done`.

### 13.3 Process Control

Router and control PIDs are shared infrastructure.

Owner PIDs are session processes.

Halt on an owner terminates that owner tree only.

Halt on shared infrastructure requires explicit confirmation and states DB scope.

### 13.4 Index

The portal index SHALL read OC2 session records using the V2 schema adapter.

V2 records SHALL NOT overwrite V1 records with equal IDs.

---

## 14. Installation Specification

### 14.1 Components

Installers:

```text
workspace/scripts/install-oc2-moderator
workspace/scripts/install-oc2-todo-timer
workspace/scripts/install-oc2-agent-control-bridge
workspace/scripts/install-oc2-gateway-auth
```

Each supports `install`, `verify`, `status`, and `uninstall`.

### 14.2 Release Layout

```text
$OC2_HOME/state/plugins/<component>/
  releases/<digest>/
  current -> releases/<digest>
```

Discovery entries live under:

```text
$OC2_HOME/config/opencode/plugins/
```

and TUI entries under the V2 `cli.json` model.

Entries are relative symlinks to the active release.

### 14.3 Checks

Install:

- verifies required tools;
- builds with the workspace toolchain;
- validates config;
- stages files;
- imports the built module and verifies exported ID;
- computes digest;
- atomically switches `current`;
- updates discovery links.

Verify:

- checks active link target;
- compares source and release digests;
- validates manifest and config;
- confirms V2 discovery entry.

Status:

- prints active release;
- prints discovery links;
- reports source drift.

Uninstall:

- removes only OC2-owned links and release state;
- rejects non-OC2 symlink targets.

### 14.4 Make Targets

Add:

```text
install-oc2-moderator verify-oc2-moderator status-oc2-moderator uninstall-oc2-moderator
install-oc2-todo-timer verify-oc2-todo-timer status-oc2-todo-timer uninstall-oc2-todo-timer
install-oc2-agent-control-bridge verify-oc2-agent-control-bridge status-oc2-agent-control-bridge uninstall-oc2-agent-control-bridge
install-oc2-gateway-auth verify-oc2-gateway-auth status-oc2-gateway-auth uninstall-oc2-gateway-auth
test-opencode2
```

---

## 15. Security and Observability

- OC2 directories are owner-only.
- Socket and DB files are owner-only.
- Shards stay on encrypted home storage.
- No OC2 process accepts an owner URL from client input.
- Router and owners bind loopback.
- Logs omit secrets, prompt text, and response text.
- Registry writes are atomic.
- Upgrade and install fail closed.
- Diagnostics name component, path, and fix.
- Isolated integration tests use temporary `OC2_HOME` and temporary git repos.

---

## 16. Test Plan

### 16.1 Unit

- Binary resolution and missing-binary error.
- Isolation path guards.
- Config seeding and preservation.
- Source selection, shard hashing, registry append.
- `--db`, `--mono`, pre-set DB, conflict error.
- V2 schema adapter read and write operations.
- Cross-shard lookup with multiple matches.
- Project reconciliation idempotence.
- Rotation backup, integrity failure, in-use refusal.
- Context resolution, validation, merge, and persistence.
- Variant ordering and off/none rejection.
- Background job lifecycle.
- Router extraction for every V2 route.
- Owner registry lock, stale cleanup, atomic writes.
- SSE fanout ordering and duplicate suppression.
- Aggregation deduplication.
- Auth metadata validation and engine selection.
- Provider config idempotence and field preservation.
- Moderator context, policy, classifier, path access, task alignment, replay.
- TODO timer formatting and reset.
- Bridge framing, validation, and bounds.
- Installer digest, verify, status, uninstall.

### 16.2 Integration

- Isolated V2 binary starts with temporary `OC2_HOME`.
- Shard created by V2 and reopened.
- Cross-shard session resume with real V2 rows.
- Project reconciliation with real V2 rows.
- Two clients attach to one owner and receive identical events.
- Closing a client keeps the owner.
- Stop interrupts one session and keeps the owner.
- Status and pending permission/question aggregation.
- Portal proxy and presence against router.
- Gateway auth with a local gateway test endpoint for each flow.
- Moderator with a local model endpoint and real V2 event stream.
- TODO timer with real TODO tool calls.
- Bridge prompt and abort against a live session.
- Installer round trip with isolated config.

### 16.3 Isolation

- Snapshot V1 config, data, state, plugin, and DB metadata before a full OC2
  command matrix.
- Prove no V1 file changed.
- Prove no OC2 file resolves under V1 roots.
- Prove `ocb` files and `oc` outputs unchanged.

### 16.4 Live

- Real gateway device/PKCE sign-in with test provider.
- Real V2 TUI, one-shot run, continue, session, and fork through router.
- Real moderator decision and replay.
- Real portal view, prompt reply, and stop.
- Real VM router tunnel path.

### 16.5 Gates

Run workspace gates:

```text
ruff format --check
ruff check
uv run python -m pytest
cargo fmt --check
cargo clippy, with warnings denied
cargo test
```

Run package gates:

```text
npm run typecheck
npm test
npm run build
bun test
bun ./node_modules/typescript/bin/tsc --noEmit
```

Run shell formatting and banned-pattern checks from the workspace hooks.

Check all new source files are under 512 lines.

---

## 17. Implementation Order

1. Probe pinned V2 binary and write the reference note.
2. Add isolation root helper and tests.
3. Add `oc2` launcher and wrapper with config seeding.
4. Add shard library, V2 schema adapter, rotation, and tests.
5. Add background job baseline.
6. Add router and owner supervisor for V2.
7. Wire wrapper auto-attach and flag translation.
8. Add portal OC2 proxy, presence, and process control.
9. Add V2 gateway auth package, config generator, and login scripts.
10. Port moderator package, TUI, CLI, installer.
11. Port TODO timer package and installer.
12. Port agent control bridge package and installer.
13. Wire thinking effort, context override, and full background parity.
14. Finish portal index and VM parity.
15. Run full isolation, integration, live, and workspace gates.

Each step lands with its tests and without touching `ocb`.

---

## 18. Open Decisions Resolved

| Decision | Value |
| --- | --- |
| V2 distribution | Pre-built `@opencode/cli`. |
| Coexistence | Full isolation through `OC2_HOME`. |
| Plugin strategy | New V2 packages; simplify and remove V1 carryover. |
| `ocb` | Unchanged. |
| Priority | Wrapper/sharding, routing/multi-client, auth/provider config, moderation, full parity. |
