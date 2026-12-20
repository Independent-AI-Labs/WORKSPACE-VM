# WORKSPACE-VM V3 - Documentation

**Date:** 2026-10-23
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
| [`requirements/REQ-OPENCODE-REMOTE-STOP.md`](requirements/REQ-OPENCODE-REMOTE-STOP.md) | OpenCode remote stop: plugin socket cancel, clean close, portal direct process termination (Draft) |
| [`requirements/REQ-OPENCODE-MODERATOR.md`](requirements/REQ-OPENCODE-MODERATOR.md) | Single response moderator: in-process `LLM.generate`, adapter end-to-end transcripts, audit JSONL, user-note and operator-goal injection, TUI session ID (Active) |
| [`requirements/REQ-OPENCODE-TODO-TIMER.md`](requirements/REQ-OPENCODE-TODO-TIMER.md) | OpenCode todo elapsed timer: persisted hourglass-diamond prefix, matching names, minute ticks, idle pause (Active) |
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
| [`specifications/SPEC-OPENCODE-REMOTE-STOP.md`](specifications/SPEC-OPENCODE-REMOTE-STOP.md) | OpenCode remote stop plugin in `workspace/remote-stop/`: socket protocol, cancel/close, shared listener, portal escalation layers, security, tests (Draft) |
| [`specifications/SPEC-OPENCODE-MODERATOR.md`](specifications/SPEC-OPENCODE-MODERATOR.md) | Single moderator: in-process `LLM.generate`, adapter transcript end-to-end, FSM, audit JSONL, user-note and operator-goal injection (Active) |
| [`specifications/SPEC-OPENCODE-TODO-TIMER.md`](specifications/SPEC-OPENCODE-TODO-TIMER.md) | Todo elapsed timer plugin: hourglass-diamond prefix, matching, minute ticks, idle rule, todo update endpoint, installer (Active) |
| [`specifications/SPEC-OPENCODE-ISOLATED-INTEGRATION-TESTS.md`](specifications/SPEC-OPENCODE-ISOLATED-INTEGRATION-TESTS.md) | Temporary-root OpenCode, plugin, database, and live-provider test contract (Draft) |
| [`specifications/SPEC-VM-HYPERVISOR.md`](specifications/SPEC-VM-HYPERVISOR.md) | Hypervisor architecture, QEMU backend, guard E2E gate |

### guides/ - operator guides

| Document | Scope |
|----------|-------|
| [`guides/PERSISTENT-QEMU-VM.md`](guides/PERSISTENT-QEMU-VM.md) | Persistent QEMU VM current capabilities, manual backup, limitations, and delivery roadmap |

### proposals/ - plans, executed migrations, and unbuilt designs

| Document | Scope |
|----------|-------|
| [`proposals/MIGRATION-PLAN.md`](proposals/MIGRATION-PLAN.md) | V3 migration master plan (Active; see banner for current phase) |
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
`requirements/` and `specifications/` trees describe shipped behavior.

### audits/ - dated audit reports

| Document | Scope |
|----------|-------|
| [`audits/GAP-ANALYSIS-A2A.md`](audits/GAP-ANALYSIS-A2A.md) | A2A codebase gap analysis against closed PR #10452 (Final, 2026-06-01) |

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
history. Earlier Traefik/macOS handover notes: see
[`../HANDOVER.md`](../HANDOVER.md) (superseded; pointer only).
