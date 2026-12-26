# WORKSPACE-VM V3 - Documentation

**Date:** 2026-12-20
**Status:** Active index

Active documentation for the WORKSPACE-VM V3 workspace. Pre-V3 docs have been
removed from the repo and are preserved in git history.

Documents are organized by type: requirement contracts (REQ-*), implementation
specifications (SPEC-*), proposed or historical plans (proposals/), and dated
audit reports (audits/). A document's status declares only that document's
state: Draft is a target, Proposed is unaccepted planning, Active is current
governance, and audits are historical evidence. Consult the linked tracker and
installed-state evidence before treating a source declaration as deployed.

Start here for onboarding: [`../README.md`](../README.md)

---

## Tree

### requirements/ - requirement contracts (REQ-*)

| Document | Scope |
|----------|-------|
| [`requirements/REQ-A2A.md`](requirements/REQ-A2A.md) | A2A remote-agent client integration, regulatory controls (Draft) |
| [`requirements/REQ-INSTALLER.md`](requirements/REQ-INSTALLER.md) | Installer lifecycle, stage boundaries, auxiliary features (Active) |
| [`requirements/REQ-LLAMA-SETUP-TUI.md`](requirements/REQ-LLAMA-SETUP-TUI.md) | `make llama-setup` unified llama/GPU setup wizard |
| [`requirements/REQ-LLAMAFILE-MINICPM5-1B.md`](requirements/REQ-LLAMAFILE-MINICPM5-1B.md) | MiniCPM5-1B llamafile bundles (server + chat) |
| [`requirements/REQ-OPENCODE-AGENT-CONTROL-BRIDGE.md`](requirements/REQ-OPENCODE-AGENT-CONTROL-BRIDGE.md) | Legacy OpenCode agent control bridge: plugin socket abort, clean close, permission and question replies, prompt bridge (Superseded) |
| [`requirements/REQ-OPENCODE-SESSION-OWNERS.md`](requirements/REQ-OPENCODE-SESSION-OWNERS.md) | Per-session detached `opencode serve` owners, session router, TUI auto-attach, event fanout, lifecycle, isolation (Draft) |
| [`requirements/REQ-OPENCODE-DB-SHARDING.md`](requirements/REQ-OPENCODE-DB-SHARDING.md) | Per-repo OpenCode database sharding (Approved, implemented 2026-09-17) |
| [`requirements/REQ-OPENCODE-MODERATOR.md`](requirements/REQ-OPENCODE-MODERATOR.md) | Single response moderator: in-process `LLM.generate`, adapter end-to-end transcripts, audit JSONL, user-note and operator-goal injection, TUI session ID (Active) |
| [`requirements/REQ-OPENCODE-TODO-TIMER.md`](requirements/REQ-OPENCODE-TODO-TIMER.md) | OpenCode todo elapsed timer: persisted hourglass-diamond prefix, matching names, minute ticks, idle pause (Active) |
| [`requirements/REQ-OPENCODE2.md`](requirements/REQ-OPENCODE2.md) | OpenCode 2.x `oc2` wrapper, isolation, sharding, routing, auth, moderation, plugins, portal, and installers (Draft) |
| [`requirements/REQ-OPENVPN.md`](requirements/REQ-OPENVPN.md) | Host and VM OpenVPN client automation |
| [`requirements/REQ-VM-HYPERVISOR.md`](requirements/REQ-VM-HYPERVISOR.md) | `make vm` dual isolation backends (Podman + QEMU) |
| [`requirements/REQ-NATIVE-VM-PACKAGES.md`](requirements/REQ-NATIVE-VM-PACKAGES.md) | Native Windows, macOS, Android, and Linux end-user package workstreams |

### specifications/ - implementation specs (SPEC-*)

| Document | Scope |
|----------|-------|
| [`specifications/SPEC-ANDROID-WORKSPACE.md`](specifications/SPEC-ANDROID-WORKSPACE.md) | Android VM app implementation design (Draft) |
| [`specifications/SPEC-INSTALLER.md`](specifications/SPEC-INSTALLER.md) | Installer registries, host TUI, storage seam writer (Active) |
| [`specifications/SPEC-LLAMA-SETUP-TUI.md`](specifications/SPEC-LLAMA-SETUP-TUI.md) | Setup wizard phases, profiles, prereq scripts |
| [`specifications/SPEC-LLAMAFILE-MINICPM5-1B.md`](specifications/SPEC-LLAMAFILE-MINICPM5-1B.md) | llamafile bundle format and CPU cosmocc build |
| [`specifications/SPEC-OPENVPN.md`](specifications/SPEC-OPENVPN.md) | `make vpn-*` automation: bootstrap, host service, VM pipeline |
| [`specifications/SPEC-OPENCODE-AGENT-CONTROL-BRIDGE.md`](specifications/SPEC-OPENCODE-AGENT-CONTROL-BRIDGE.md) | Legacy OpenCode agent control bridge plugin: socket protocol, abort/close, prompt bridge, escalation layers (Superseded) |
| [`specifications/SPEC-OPENCODE-SESSION-OWNERS.md`](specifications/SPEC-OPENCODE-SESSION-OWNERS.md) | Per-session owner daemon: registry, router route table, SSE fanout, owner lifecycle, TUI attach flags, portal/VM integration, tests (Draft) |
| [`specifications/SPEC-OPENCODE-MODERATOR.md`](specifications/SPEC-OPENCODE-MODERATOR.md) | Single moderator: in-process `LLM.generate`, adapter transcript end-to-end, FSM, audit JSONL, user-note and operator-goal injection (Active) |
| [`specifications/SPEC-OPENCODE-TODO-TIMER.md`](specifications/SPEC-OPENCODE-TODO-TIMER.md) | Todo elapsed timer plugin: hourglass-diamond prefix, matching, minute ticks, idle rule, todo update endpoint, installer (Active) |
| [`specifications/SPEC-OPENCODE-ISOLATED-INTEGRATION-TESTS.md`](specifications/SPEC-OPENCODE-ISOLATED-INTEGRATION-TESTS.md) | Temporary-root OpenCode, plugin, database, and live-provider test contract (Draft) |
| [`specifications/SPEC-OPENCODE2.md`](specifications/SPEC-OPENCODE2.md) | OpenCode 2.x `oc2` design: binary probe, isolation roots, shard schema adapter, router ownership, gateway auth, moderator/TODO/bridge ports, installers, tests (Draft) |
| [`specifications/SPEC-VM-HYPERVISOR.md`](specifications/SPEC-VM-HYPERVISOR.md) | Hypervisor architecture, QEMU backend, guard E2E gate |

### guides/ - operator guides

| Document | Scope |
|----------|-------|
| [`guides/PERSISTENT-QEMU-VM.md`](guides/PERSISTENT-QEMU-VM.md) | Persistent QEMU VM current capabilities, manual backup, limitations, and delivery roadmap |

### proposals/ - plans, executed migrations, and unbuilt designs

| Document | Scope |
|----------|-------|
| [`proposals/MIGRATION-PLAN.md`](proposals/MIGRATION-PLAN.md) | V3 migration master plan (Historical; superseded by REQ/SPEC trees) |
| [`proposals/MIGRATION-CLI-COMPONENTS-TO-DATAOPS.md`](proposals/MIGRATION-CLI-COMPONENTS-TO-DATAOPS.md) | CLI components move to WORKSPACE-DATAOPS (Executed 2026-06-01) |
| [`proposals/REQ-AGENT-POLICY.md`](proposals/REQ-AGENT-POLICY.md) | Agent policy engine: named-rule YAML DSL, Bun execution, audit trail (Proposal - unbuilt) |
| [`proposals/SPEC-AGENT-POLICY.md`](proposals/SPEC-AGENT-POLICY.md) | Policy engine implementation design: bash + yq pipeline, static plugin (Proposal - unbuilt) |
| [`proposals/REQ-NOTIFICATIONS.md`](proposals/REQ-NOTIFICATIONS.md) | Notification engine: priority, cooldown state, channel fan-out (Proposal - unbuilt) |
| [`proposals/SPEC-NOTIFICATIONS.md`](proposals/SPEC-NOTIFICATIONS.md) | Notification engine implementation design (Proposal - unbuilt) |
| [`proposals/SPEC-A2A.md`](proposals/SPEC-A2A.md) | A2A client implementation design (Proposal - unbuilt) |
| [`proposals/REQ-ANDROID-WORKSPACE.md`](proposals/REQ-ANDROID-WORKSPACE.md) | Native Android app plus WSL or chroot developer path (Proposal - unbuilt) |

Documents marked **Proposal - unbuilt** were relocated here on 2026-12-04 after an
audit traced their claims to the shipped tree and found no implementation. Each
carries a banner naming the evidence. They are retained as design intent. The
`requirements/` and `specifications/` trees describe shipped or in-progress
behavior. Exceptions marked Draft: `REQ-A2A` (companion `SPEC-A2A` is an
unbuilt proposal), `SPEC-ANDROID-WORKSPACE`, `SPEC-OPENCODE-ISOLATED-INTEGRATION-TESTS`,
and `REQ-NATIVE-VM-PACKAGES`.

### audits/ - dated audit reports

| Document | Scope |
|----------|-------|
| [`audits/GAP-ANALYSIS-A2A.md`](audits/GAP-ANALYSIS-A2A.md) | A2A codebase gap analysis against closed PR #10452 (Final, 2026-06-01) |
| [`audits/AUDIT-SHELL-GUARD-BYPASS-SURFACE-2026-08.md`](audits/AUDIT-SHELL-GUARD-BYPASS-SURFACE-2026-08.md) | `/bin/bash.real` root bypass surface (Partially remediated) |
| [`audits/AUDIT-SYSTEMD-DEPLOYMENT-SOURCE-DRIFT-2026-08.md`](audits/AUDIT-SYSTEMD-DEPLOYMENT-SOURCE-DRIFT-2026-08.md) | Systemd unit drift vs provisioning source (Remediated; rotation unverified) |
| [`audits/AUDIT-BOOT-DIRECTORY-OWNERSHIP-AND-TRUST-BOUNDARIES-2026-08.md`](audits/AUDIT-BOOT-DIRECTORY-OWNERSHIP-AND-TRUST-BOUNDARIES-2026-08.md) | Boot-directory trust domains (Partially implemented) |
| [`AUDIT-DEPS.md`](AUDIT-DEPS.md) | Dependency registries and hardcoded pins (Open) |

Gateway audits formerly here moved to `projects/WORKSPACE-GATEWAY/docs/audits/`
on 2026-12-20.

### Trackers

| Document | Scope |
|----------|-------|
| [`TODO-REMEDIATION.md`](TODO-REMEDIATION.md) | Deferred remediation items with execution evidence |

### benchmarks/ - dated benchmark reports

| Document | Scope |
|----------|-------|
| [`benchmarks/moderator-local-models.md`](benchmarks/moderator-local-models.md) | Local GGUF moderator probe (2026-11-05, historical prompt) |
| [`benchmarks/moderator-opencode-nonreason.md`](benchmarks/moderator-opencode-nonreason.md) | Non-reasoning provider moderator scores (2026-11-05, historical prompt) |

Generated note-injection reports live in `workspace/moderator/benchmarks/`
(written by `workspace/moderator/tests/messages-inject.live.ts`).

### benchmarking/

Generated report data (for example `llamafile-transcript-classifier/`). Every file
here is machine-written benchmark output. See
[`../benchmarks/llamafile/transcript_classifier/README.md`](../benchmarks/llamafile/transcript_classifier/README.md)
for the benchmark itself.

---

## Reading order for newcomers

1. [`../README.md`](../README.md) - workspace overview and make targets.
2. [`requirements/REQ-VM-HYPERVISOR.md`](requirements/REQ-VM-HYPERVISOR.md) + [`specifications/SPEC-VM-HYPERVISOR.md`](specifications/SPEC-VM-HYPERVISOR.md) - agent VM isolation backends and the authoritative guard E2E gate.
3. [`guides/PERSISTENT-QEMU-VM.md`](guides/PERSISTENT-QEMU-VM.md) - current persistent QEMU behavior, limitations, and roadmap.
4. [`requirements/REQ-NATIVE-VM-PACKAGES.md`](requirements/REQ-NATIVE-VM-PACKAGES.md) - native Windows, macOS, Android, and Linux package workstreams.
5. [`requirements/REQ-OPENVPN.md`](requirements/REQ-OPENVPN.md) + [`specifications/SPEC-OPENVPN.md`](specifications/SPEC-OPENVPN.md) - host/VM VPN automation.
6. [`requirements/REQ-LLAMA-SETUP-TUI.md`](requirements/REQ-LLAMA-SETUP-TUI.md) + [`specifications/SPEC-LLAMAFILE-MINICPM5-1B.md`](specifications/SPEC-LLAMAFILE-MINICPM5-1B.md) - local LLM inference stack.
7. Unbuilt design proposals (`proposals/REQ-AGENT-POLICY`, `proposals/REQ-NOTIFICATIONS`, `proposals/REQ-ANDROID-WORKSPACE`, `proposals/SPEC-A2A` and their companions) plus the draft `requirements/REQ-A2A` contract - planned features with no implementation.
8. [`proposals/MIGRATION-PLAN.md`](proposals/MIGRATION-PLAN.md) - historical V3 phase context.

## Archive

V2-era documentation has been removed from the repo and is preserved in git
history. Pointer-only files (`HANDOVER.md`, `OPS-FAST-STORAGE.md`,
`REQ-INSTALL-STORAGE.md`) were deleted 2026-12-20; storage docs live in
WORKSPACE-DATAOPS.
