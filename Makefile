# Makefile for WORKSPACE Agents
MAKEFILE_DIR := $(dir $(abspath $(lastword $(MAKEFILE_LIST))))
# Platform detection. On macOS, prefer Homebrew bash 5.x over /bin/bash
# (3.2) for nameref support. The Homebrew gnubin directories are
# prepended to PATH so GNU coreutils, gnu-sed, and findutils shadow
# the BSD equivalents.
_OS := $(shell uname -s)
_ARCH := $(shell uname -m)
ifeq ($(_OS),Darwin)
ifeq ($(_ARCH),arm64)
_HB_PREFIX := /opt/homebrew
else
_HB_PREFIX := /usr/local
endif
else
_HB_PREFIX :=
endif

# Root detection happens before selecting the guarded shell for every recipe.
ifeq ($(shell id -u),0)
SHELL := /bin/bash
SCRIPT_BASH := /bin/bash
else ifeq ($(_OS),Darwin)
SHELL := $(_HB_PREFIX)/bin/bash
SCRIPT_BASH := bash
else
SHELL := /bin/bash
SCRIPT_BASH := bash
endif

BUN_BIN := $(HOME)/.bun/bin/bun
ifeq ($(_OS),Darwin)
export PATH := $(_HB_PREFIX)/opt/coreutils/libexec/gnubin:$(_HB_PREFIX)/opt/gnu-sed/libexec/gnubin:$(_HB_PREFIX)/opt/findutils/libexec/gnubin:$(_HB_PREFIX)/bin:$(PATH)
else
export PATH := $(PATH)
endif

# CI provides shared configs (ruff.toml, mypy.toml) and bootstrapped
# tools (uv, ansible, gitleaks). VM-root delegates to CI for these.
CI_DIR := /opt/workspace-ci
GUARD_DIR := $(abspath projects/WORKSPACE-GUARD)
CI_BOOT_NAME := $(if $(filter Darwin,$(_OS)),.boot-macos,.boot-linux)
CI_BOOT_BIN := $(CI_DIR)/$(CI_BOOT_NAME)/bin
CI_RUFF := $(CI_DIR)/ruff.toml
CI_MYPY := $(CI_DIR)/mypy.toml
UV := $(CI_BOOT_BIN)/uv
MOON := $(CI_BOOT_BIN)/moon
AUX_DEFAULTS_DEFAULT := workspace/config/install-aux-defaults.yaml
AUX_DEFAULTS ?= $(AUX_DEFAULTS_DEFAULT)
AUX_INSTALLER := $(UV) run python -m workspace.scripts.host_setup_installer
# User-configurable (env or CLI override); uses CI's boot bin when omitted
ANSIBLE_PLAYBOOK ?= $(CI_BOOT_BIN)/ansible-playbook
# Containment: uv-managed interpreters live inside CI's boot dir, never in
# $HOME/.local/share/uv/python (no unsanctioned HOME/system resources)
export UV_PYTHON_INSTALL_DIR := $(CURDIR)/$(CI_BOOT_NAME)/python

# cmake 4.x dropped support for cmake_minimum_required < 3.5. python-olm
# uses cmake_minimum_required(VERSION 2.x). Set policy version floor so the
# build succeeds without patching upstream.
export CMAKE_POLICY_VERSION_MINIMUM := 3.5

# Contract compliance
-include $(CI_DIR)/lib/makefile_contract.mk

# =============================================================================
# Help
# =============================================================================

.PHONY: help
help: ## Show this help message
	echo "WORKSPACE Agents - Available targets:"
	echo ""
	awk 'BEGIN {FS = ":.*?## "} /^[a-zA-Z_-]+:.*?## / {printf "  %-28s %s\n", $$1, $$2}' $(MAKEFILE_LIST)
	echo ""
	echo "Guard ops: sudo make guard-up | guard-refresh | guard-check | guard-down | guard-reset"
	echo "(alias: refresh-guard -> guard-refresh)"

# =============================================================================
# Init & System Dependencies
# =============================================================================

.PHONY: init-check
init-check: ## Check system dependencies (via CI resolver)
	$(SCRIPT_BASH) $(CI_DIR)/scripts/install-system-deps --check

.PHONY: init
init: init-system ## Install system dependencies, then privileged bootstrap when root
	if [ "$$(id -u)" = "0" ]; then \
		$(MAKE) init-root; \
	else \
		echo ""; \
		echo "⚠️  Privileged bootstrap steps remain (deploy-ci, guard install,"; \
		echo "    root-owned hook/exemption files, syslog limits). Run: sudo make init"; \
	fi

# System packages only (no deploy-ci / guard / hooks). Used directly by
# the VM image build, where /opt/workspace-ci is copied in pre-sealed.
.PHONY: init-system
init-system: ## Install system packages only (platform-aware: brew on macOS, two-phase sudo on Linux)
ifeq ($(_OS),Darwin)
	echo "==> Installing Homebrew + GNU tools (macOS)..."
	bash $(CI_DIR)/scripts/bootstrap-homebrew
	echo "==> Installing system packages (from config/system-deps.yaml)..."
	bash $(CI_DIR)/scripts/install-system-deps --install
	echo "==> macOS system dependencies installed."
else
	echo "==> Installing system packages (Linux, two-phase sudo)..."
	_missing=$$(mktemp); trap 'rm -f "$$_missing"' EXIT; \
	bash $(CI_DIR)/scripts/install-system-deps --export-missing "$$_missing" && \
	bash $(CI_DIR)/scripts/install-system-deps --install-only "$$_missing"
endif

# Privileged bootstrap (audit 2026-07-18 section 4.6). Every step that
# needs root lives here so `make install` / `install-ci` stay non-root.
# projects/WORKSPACE-CI must already exist (cloned by non-root
# ensure-repos); /opt/workspace-ci is published from it exclusively via
# deploy-ci, which verifies and seals the complete artifact.
.PHONY: init-root
init-root: ## (ROOT) Privileged bootstrap: deploy-ci + guard + hooks/exemptions + syslog limits
	if [ "$$(id -u)" != "0" ]; then \
		echo "ERROR: init-root needs root: sudo make init" >&2; exit 1; \
	fi
	if [ ! -d projects/WORKSPACE-CI ]; then \
		echo "ERROR: projects/WORKSPACE-CI missing." >&2; \
		echo "Run 'make ensure-repos' as the agent user first, then re-run: sudo make init" >&2; \
		exit 1; \
	fi
	_agent_home=$$(getent passwd "$${SUDO_USER:-root}" | cut -d: -f6); \
	HOME="$${_agent_home:-$$HOME}" $(MAKE) -C projects/WORKSPACE-CI deploy-ci
	if [ ! -d .venv ]; then \
		echo "Host configuration skipped: .venv missing."; \
		echo "Run 'make install' first, then re-run 'sudo make init' or 'make install-aux'."; \
	elif [ -t 0 ] && [ "$(AUX_DEFAULTS)" = "$(AUX_DEFAULTS_DEFAULT)" ]; then \
		$(UV) run --no-sync python -m workspace.scripts.host_setup_installer --scope all; \
	else \
		$(UV) run --no-sync python -m workspace.scripts.host_setup_installer \
			--defaults "$(AUX_DEFAULTS)" --scope all; \
	fi
	$(MAKE) install-guard-host-exec
	$(MAKE) install-hooks-recursive
	$(MAKE) enforce-syslog-limits
	$(MAKE) enforce-multi-server-limits
	echo "✅ Privileged bootstrap complete"

# =============================================================================
# Core Bootstrap
# =============================================================================

.PHONY: core
core: require-non-root ## Bootstrap CI tools (uv + ansible + node) + VM-specific tools (uv python + git-xet)
	echo "🔧 Verifying deployed CI tools..."
	if [ ! -x "$(UV)" ]; then \
		echo "ERROR: /opt/workspace-ci is not provisioned (missing $(UV))." >&2; \
		echo "Bootstrap it with: git clone <CI repo> projects/WORKSPACE-CI && sudo make -C projects/WORKSPACE-CI deploy-ci" >&2; \
		exit 1; \
	fi
	test -x "$(ANSIBLE_PLAYBOOK)" && test -x "$(CI_BOOT_BIN)/node"
	echo "🔧 Bootstrapping VM-specific tools..."
	WORKSPACE_ROOT="$$(pwd)" bash workspace/scripts/bootstrap/bootstrap_python.sh
	WORKSPACE_ROOT="$$(pwd)" bash workspace/scripts/bootstrap/bootstrap_git_xet.sh
	echo "✅ Core bootstrap complete"

# =============================================================================
# Installation
# =============================================================================

.PHONY: ci-install-deps
ci-install-deps: ensure-repos ## Install CI project deps (boot tools, Python venv, gitleaks) - delegates to CI
	test -x "$(UV)" && test -x "$(CI_BOOT_BIN)/gitleaks"
	echo "✅ Sealed WORKSPACE-CI dependencies already installed"

.PHONY: require-non-root
require-non-root:
	if [ "$$(id -u)" = "0" ]; then \
		echo "ERROR: local installation must run as the checkout owner, not root" >&2; exit 1; \
	fi
	_boot="$(CURDIR)/$(CI_BOOT_NAME)"; \
	if [ -e "$$_boot" ] && [ ! -O "$$_boot" ]; then \
		echo "ERROR: checkout boot directory is not owned by the current user: $$_boot" >&2; exit 1; \
	fi; \
	if [ -e "$$_boot" ] && [ ! -w "$$_boot" ]; then \
		echo "ERROR: checkout boot directory is not writable: $$_boot" >&2; exit 1; \
	fi

.PHONY: install
install: require-non-root init-check sync-package ## Interactive TUI to select and install components
	$(UV) run python workspace/scripts/bootstrap_installer.py && \
	$(MAKE) register-extensions && \
	$(MAKE) install-shell && \
	$(MAKE) ci-install-deps && \
	$(MAKE) install-deps-recursive && \
	$(MAKE) install-aux-ci && \
	bash workspace/scripts/shell/shell-setup --welcome && \
	echo "" && \
	echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━" && \
	echo "⚠️  PRIVILEGED BOOTSTRAP REQUIRED (needs sudo):" && \
	echo "" && \
	echo "    sudo make init" && \
	echo "" && \
	echo "    Deploys /opt/workspace-ci from WORKSPACE-CI, installs the git" && \
	echo "    guard, root-owns hooks + exemption files in every consumer" && \
	echo "    repo, enforces syslog limits (INCIDENT-2026-07-05), and raises" && \
	echo "    multi-server capacity limits (inotify/conntrack/sockets/fds)." && \
	echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
.PHONY: install-qemu
install-qemu: require-non-root ## Install QEMU + firmware into platform boot directory (GPL-2.0)
	bash workspace/scripts/bootstrap/bootstrap_qemu.sh

.PHONY: llama-setup
llama-setup: init-check sync-package ## Interactive TUI for llama/hardware lifecycle
	$(UV) run python workspace/scripts/llama_setup_installer.py

.PHONY: llama-setup-ci
llama-setup-ci: init-check sync-package ## Non-interactive llama/hardware setup (llama-setup-defaults.yaml)
	$(UV) run python workspace/scripts/llama_setup_installer.py \
		--defaults workspace/config/llama-setup-defaults.yaml

.PHONY: llama-setup-embedding-ci
llama-setup-embedding-ci: init-check sync-package ## Non-interactive embedding server setup
	$(UV) run python workspace/scripts/llama_setup_installer.py \
		--defaults workspace/config/llama-setup-embedding-defaults.yaml

INSTALL_DEFAULTS ?= workspace/config/install-defaults.yaml

# VM builds pass WORKSPACE_REPOS_STAGED=1 so repo pulls are skipped everywhere
# (installer + bootstrap-repos). Export it to all recipe environments.
export WORKSPACE_REPOS_STAGED
# VM builds pass CI_WORKSPACE_ROOT explicitly (deployed CI lives outside the
# guest workspace). Export it so nested repos' ci.sh resolves the right root.
export CI_WORKSPACE_ROOT

.PHONY: install-ci
install-ci: require-non-root init-check sync-package ## Non-interactive component install (INSTALL_DEFAULTS=<file>, default install-defaults.yaml)
	test -f "$(INSTALL_DEFAULTS)" || { echo "ERROR: INSTALL_DEFAULTS file not found: $(INSTALL_DEFAULTS)" >&2; exit 1; }
	$(UV) run python workspace/scripts/bootstrap_installer.py --defaults "$(INSTALL_DEFAULTS)" && \
	$(MAKE) register-extensions && \
	$(MAKE) install-shell && \
	$(MAKE) ci-install-deps && \
	$(MAKE) install-deps-recursive && \
	$(MAKE) install-aux-ci && \
	echo "✨ Installation complete (CI mode)!" && \
	echo "" && \
	echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━" && \
	echo "⚠️  PRIVILEGED BOOTSTRAP REQUIRED (needs sudo):" && \
	echo "" && \
	echo "    sudo make init" && \
	echo "" && \
	echo "    Deploys /opt/workspace-ci from WORKSPACE-CI, installs the git" && \
	echo "    guard, root-owns hooks + exemption files in every consumer" && \
	echo "    repo, enforces syslog limits (INCIDENT-2026-07-05), and raises" && \
	echo "    multi-server capacity limits (inotify/conntrack/sockets/fds)." && \
	echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"

.PHONY: install-aux install-aux-ci
install-aux: require-non-root install-package ## Interactive host configuration (agent-scope features)
	$(AUX_INSTALLER) --scope agent

install-aux-ci: require-non-root install-package ## Non-interactive host configuration (agent-scope defaults)
	$(AUX_INSTALLER) --defaults "$(AUX_DEFAULTS)" --scope agent

# WORKSPACE-GUARD: git protection (delegates to CI + WORKSPACE-GUARD)
# Guard targets require git over SSH (ensure-repos pulls every workspace
# repo). When invoked under `sudo make build-guard`, bootstrap-repos
# reconstructs SSH_AUTH_SOCK + HOME from its /proc ancestor chain so the
# operator does not need --preserve-env=... flags. build-guard writes only
# to WORKSPACE-GUARD/target/; under sudo the cargo chown block returns
# that tree to SUDO_USER so future agent-uid rebuilds are unblocked.
# sync-package is deliberately NOT a prerequisite: `uv sync` would create
# a root-owned .venv/ under sudo, and the guard's cap-grant does NOT
# reach uv/cargo (only /usr/bin/git is wrapped). Run `make sync-package`
# as the agent (no sudo) when Python deps are needed.
# =============================================================================
# WORKSPACE-GUARD
# =============================================================================

.PHONY: build-guard
build-guard: ensure-repos ## Build git-guard binary (operator: sudo make build-guard) - delegates to CI
	$(MAKE) -C $(GUARD_DIR) build-guard

.PHONY: install-guard install-guard-host-exec reconcile-guard-host-exec check-guard-host-exec
.PHONY: uninstall-guard purge-guard-state install-host-stack-phase5
.PHONY: guard-up guard-refresh guard-check guard-down guard-reset refresh-guard
install-guard: install-guard-host-exec ## Alias for install-guard-host-exec
refresh-guard: ## Alias for guard-refresh (workspace root)
	$(MAKE) -C $(GUARD_DIR) guard-refresh
install-guard-host-exec reconcile-guard-host-exec check-guard-host-exec \
uninstall-guard purge-guard-state install-host-stack-phase5 \
guard-up guard-refresh guard-check guard-down guard-reset:
	$(MAKE) -C $(GUARD_DIR) $@

# =============================================================================
# System Hardening
# =============================================================================

.PHONY: enforce-syslog-limits
enforce-syslog-limits: ## Enforce system-level log ceilings (needs sudo) - delegates to CI
	$(SCRIPT_BASH) $(CI_DIR)/scripts/enforce-syslog-limits

.PHONY: enforce-multi-server-limits
enforce-multi-server-limits: ## Enforce multi-server capacity limits: inotify/conntrack/socket/fd (needs sudo)
	if [ "$$(id -u)" != "0" ]; then \
		echo "ERROR: enforce-multi-server-limits requires root. Run: sudo make enforce-multi-server-limits" >&2; \
		exit 1; \
	fi
	$(SCRIPT_BASH) scripts/setup/configure-multi-server-limits.sh

# Fast-storage provisioning and migration moved to WORKSPACE-DATAOPS:
#   sudo make -C projects/WORKSPACE-DATAOPS storage-provision [DRY_RUN=1]
#   make -C projects/WORKSPACE-DATAOPS storage-migrate [DRY_RUN=1]
# See projects/WORKSPACE-DATAOPS/docs/runbooks/RUNBOOK-STORAGE.md.

.PHONY: install-diagnostics
install-diagnostics: ## Install + start the hang-evidence sampler user unit
	install -D -m 755 scripts/setup/hang-evidence-sampler.sh \
		"$(HOME)/.local/bin/hang-evidence-sampler.sh"
	install -D -m 644 scripts/setup/hang-evidence-sampler.service \
		"$(HOME)/.config/systemd/user/hang-evidence-sampler.service"
	systemctl --user daemon-reload
	systemctl --user enable --now hang-evidence-sampler.service
	sleep 3
	systemctl --user --no-pager status hang-evidence-sampler.service

.PHONY: install-user-units
install-user-units: install-jobs-slice install-failure-notify ## Install the shared systemd user units

.PHONY: install-jobs-slice
install-jobs-slice: ## Install the shared memory cap for oc bg jobs
	install -D -m 644 scripts/services/workspace-jobs.slice \
		"$(HOME)/.config/systemd/user/workspace-jobs.slice"
	systemctl --user daemon-reload

.PHONY: install-failure-notify
install-failure-notify: ## Install the alert unit that OnFailure= lines refer to
	install -D -m 755 scripts/services/workspace_failure_notify.sh \
		"$(HOME)/.local/bin/workspace_failure_notify.sh"
	install -D -m 644 scripts/services/workspace-failure-notify@.service \
		"$(HOME)/.config/systemd/user/workspace-failure-notify@.service"
	systemctl --user daemon-reload

.PHONY: diagnostics-status
diagnostics-status: ## Tail the hang-evidence sampler output
	ls -la /mnt/ws-fast/diag/
	for f in psi load mem disk kern fd; do \
		echo "--- $$f (last 3) ---"; \
		tail -n 3 "/mnt/ws-fast/diag/$$f.log"; \
	done

# =============================================================================
# Repos
# =============================================================================

.PHONY: ensure-repos
ensure-repos: ## Clone every workspace repo per moon.yml metadata
	bash workspace/scripts/bin/bootstrap-repos --pull

# =============================================================================
# Package Sync
# =============================================================================

.PHONY: sync-package
sync-package: core ## Sync package dependencies via uv
	$(MAKE) ensure-repos
	echo "🔧 Syncing workspace..."
	$(UV) sync --extra dev
	echo "✅ Package 'workspace' installed with dev dependencies"

.PHONY: install-package
install-package: ## Lightweight uv sync (dev extras only, no boot/repos)
	$(UV) sync --extra dev

# =============================================================================
# Configuration
# =============================================================================

.PHONY: setup-config
setup-config: setup-automation ## Setup configuration files

.PHONY: setup-automation
setup-automation: ## Setup automation configuration
	echo "⚙️  Setting up automation configuration..."
	if [ ! -f "workspace/config/automation.yaml" ]; then \
		if [ -f "workspace/config/automation.template.yaml" ]; then \
			cp "workspace/config/automation.template.yaml" "workspace/config/automation.yaml"; \
			echo "✅ Created workspace/config/automation.yaml from template"; \
		else \
			echo "⚠️  Template workspace/config/automation.template.yaml not found"; \
		fi \
	else \
		echo "ℹ️  Automation configuration already exists at workspace/config/automation.yaml"; \
	fi

# =============================================================================
# Extensions
# =============================================================================

.PHONY: register-extensions
register-extensions: ## (CONTROL PLANE) Register extensions in the platform boot bin
	echo "🔌 Registering extensions in ~/.bashrc..."
	$(UV) run python workspace/scripts/register_extensions.py

# =============================================================================
# Shell
# =============================================================================

.PHONY: install-shell
install-shell: ## Install WORKSPACE shell environment to ~/.bashrc
	echo "🐚 Installing shell environment..."
	bash workspace/scripts/shell/shell-setup --install
	echo "✅ Shell environment installed"

.PHONY: uninstall-shell
uninstall-shell: ## Remove WORKSPACE shell environment from ~/.bashrc
	bash workspace/scripts/shell/shell-setup --uninstall

.PHONY: install-moderator verify-moderator status-moderator uninstall-moderator
install-moderator: ## Install the response moderator OpenCode plugin release
	bash workspace/scripts/install-moderator install
verify-moderator: ## Verify the active response moderator release
	bash workspace/scripts/install-moderator verify
status-moderator: ## Show response moderator release status and drift
	bash workspace/scripts/install-moderator status
uninstall-moderator: ## Remove the installed response moderator release
	bash workspace/scripts/install-moderator uninstall

.PHONY: install-oc2-moderator verify-oc2-moderator status-oc2-moderator uninstall-oc2-moderator
install-oc2-moderator: ## Install the OpenCode 2.x response moderator plugin release
	bash workspace/scripts/install-oc2-moderator install
verify-oc2-moderator: ## Verify the active OpenCode 2.x moderator release
	bash workspace/scripts/install-oc2-moderator verify
status-oc2-moderator: ## Show OpenCode 2.x moderator release status
	bash workspace/scripts/install-oc2-moderator status
uninstall-oc2-moderator: ## Remove the OpenCode 2.x moderator release
	bash workspace/scripts/install-oc2-moderator uninstall

.PHONY: install-oc2-todo-timer verify-oc2-todo-timer status-oc2-todo-timer uninstall-oc2-todo-timer
install-oc2-todo-timer: ## Install the OpenCode 2.x todo elapsed timer plugin release
	bash workspace/scripts/install-oc2-todo-timer install
verify-oc2-todo-timer: ## Verify the active OpenCode 2.x todo timer release
	bash workspace/scripts/install-oc2-todo-timer verify
status-oc2-todo-timer: ## Show OpenCode 2.x todo timer release status
	bash workspace/scripts/install-oc2-todo-timer status
uninstall-oc2-todo-timer: ## Remove the OpenCode 2.x todo timer release
	bash workspace/scripts/install-oc2-todo-timer uninstall

.PHONY: install-oc2-agent-control-bridge verify-oc2-agent-control-bridge status-oc2-agent-control-bridge uninstall-oc2-agent-control-bridge
install-oc2-agent-control-bridge: ## Install the OpenCode 2.x agent control bridge plugin release
	bash workspace/scripts/install-oc2-agent-control-bridge install
verify-oc2-agent-control-bridge: ## Verify the active OpenCode 2.x agent control bridge release
	bash workspace/scripts/install-oc2-agent-control-bridge verify
status-oc2-agent-control-bridge: ## Show OpenCode 2.x agent control bridge release status
	bash workspace/scripts/install-oc2-agent-control-bridge status
uninstall-oc2-agent-control-bridge: ## Remove the OpenCode 2.x agent control bridge release
	bash workspace/scripts/install-oc2-agent-control-bridge uninstall

.PHONY: install-oc2-gateway-auth verify-oc2-gateway-auth status-oc2-gateway-auth uninstall-oc2-gateway-auth
install-oc2-gateway-auth: ## Install the OpenCode 2.x gateway auth plugin release
	bash projects/WORKSPACE-GATEWAY/res/scripts/access/install-oc2-gateway-auth install
verify-oc2-gateway-auth: ## Verify the active OpenCode 2.x gateway auth release
	bash projects/WORKSPACE-GATEWAY/res/scripts/access/install-oc2-gateway-auth verify
status-oc2-gateway-auth: ## Show OpenCode 2.x gateway auth release status
	bash projects/WORKSPACE-GATEWAY/res/scripts/access/install-oc2-gateway-auth status
uninstall-oc2-gateway-auth: ## Remove the OpenCode 2.x gateway auth release
	bash projects/WORKSPACE-GATEWAY/res/scripts/access/install-oc2-gateway-auth uninstall

.PHONY: rotate-oc2-shard
rotate-oc2-shard: ## Back up this repo's OpenCode 2.x DB shard and create a fresh shard
	$(SCRIPT_BASH) workspace/scripts/rotate-oc2-shard.sh \
		--repo-root "$(patsubst %/,%,$(MAKEFILE_DIR))" \
		--backup-dir "$(SHARD_BACKUP_DIR)"

.PHONY: oc-status oc-restart
oc-status: ## Show all OpenCode 1, OpenCode 2 and VM sessions (ARGS="[--watch | --json] [--source host|oc2|<vm>]")
	$(UV) run python -m workspace.cli.oc_restart status $(ARGS)
oc-restart: ## Restart idle OpenCode sessions, then wait for you to pause running ones (ARGS="[--idle-only] [--dry-run] [--routers] [--source <s>] [--db <db>] [--session <id>]")
	$(UV) run python -m workspace.cli.oc_restart restart $(ARGS)

.PHONY: restart-oc-routers
restart-oc-routers: ## Restart idle OpenCode routers that lack WORKSPACE_ROOT (ARGS="--all | --db <db> [--wait <s>] [--force] [--stop-unused] [--dry-run]")
	WORKSPACE_ROOT="$(patsubst %/,%,$(MAKEFILE_DIR))" \
		"$(MAKEFILE_DIR)/.boot-linux/node-env/bin/node" \
		workspace/scripts/oc-router-restart.mjs $(or $(ARGS),--missing-root)

.PHONY: install-todo-timer verify-todo-timer status-todo-timer uninstall-todo-timer
install-todo-timer: ## Install the OpenCode todo elapsed timer plugin release
	bash workspace/scripts/install-todo-timer install
verify-todo-timer: ## Verify the active todo elapsed timer plugin release
	bash workspace/scripts/install-todo-timer verify
status-todo-timer: ## Show todo elapsed timer plugin release status and drift
	bash workspace/scripts/install-todo-timer status
uninstall-todo-timer: ## Remove the installed todo elapsed timer plugin release
	bash workspace/scripts/install-todo-timer uninstall

.PHONY: install-agent-control-bridge verify-agent-control-bridge status-agent-control-bridge uninstall-agent-control-bridge
install-agent-control-bridge: ## Install the OpenCode agent control bridge plugin release
	bash workspace/scripts/install-agent-control-bridge install
verify-agent-control-bridge: ## Verify the active agent control bridge plugin release
	bash workspace/scripts/install-agent-control-bridge verify
status-agent-control-bridge: ## Show agent control bridge plugin release status and drift
	bash workspace/scripts/install-agent-control-bridge status
uninstall-agent-control-bridge: ## Remove the installed agent control bridge plugin release
	bash workspace/scripts/install-agent-control-bridge uninstall

# =============================================================================
# VM Management
# =============================================================================

# Arguments are make variables, never extra goals:
#   make vm CONFIG=<yaml>              make vm-stop ID=<uuid>
#   make vm-delete ID=<uuid> PURGE=1   make vm-exec ID=<uuid> CMD='ls -la'
#   make vm-logs ID=<uuid> ARGS='--follow --tail 50'
#   make vm-rebuild ID=<uuid> FRESH=1  make vm-snapshot ID=<uuid> ACTION=create NAME=<n>
#   make vm-export ID=<uuid> DEST=<path>  make vm-import SRC=<path>
#   make vm-autostart ACTION=enable|disable ID=<uuid>

VM_CLI := bash workspace/scripts/bin/vm
vm_require = $(if $(strip $($(1))),,$(error $@: $(1) is required - usage: make $@ $(2)))

.PHONY: vm vm-start vm-stop vm-resume vm-delete vm-kill vm-shell vm-exec \
	vm-logs vm-list vm-catalog vm-status vm-rebuild vm-sync vm-config vm-cert \
	vm-snapshot vm-export vm-import vm-autostart

vm: ## Build and start a VM: make vm CONFIG=<yaml>
	$(call vm_require,CONFIG,CONFIG=<config.yaml>)
	$(VM_CLI) create "$(CONFIG)"
vm-start: ## Start a stopped VM: make vm-start ID=<uuid>
	$(call vm_require,ID,ID=<uuid>)
	$(VM_CLI) start "$(ID)"
vm-stop: ## Stop a running VM: make vm-stop ID=<uuid>
	$(call vm_require,ID,ID=<uuid>)
	$(VM_CLI) stop "$(ID)"
vm-resume: ## Start a stopped VM (alias): make vm-resume ID=<uuid>
	$(call vm_require,ID,ID=<uuid>)
	$(VM_CLI) start "$(ID)"
vm-delete: ## Delete a VM; PURGE=1 also removes volumes or disks
	$(call vm_require,ID,ID=<uuid> [PURGE=1])
	$(VM_CLI) delete "$(ID)" $(if $(filter 1,$(PURGE)),--purge)
vm-kill: ## Send SIGKILL via the stored PID: make vm-kill ID=<uuid>
	$(call vm_require,ID,ID=<uuid>)
	$(VM_CLI) kill "$(ID)"
vm-shell: ## Open an interactive shell: make vm-shell ID=<uuid>
	$(call vm_require,ID,ID=<uuid>)
	$(VM_CLI) shell "$(ID)"
# CMD reaches bash through the environment unexpanded ($(value)), so make never
# re-parses its quoting or expands `$VAR` references meant for the VM shell.
vm-exec: export VM_EXEC_CMD = $(value CMD)
vm-exec: ## Run a command: make vm-exec ID=<uuid> CMD='<command>'
	$(call vm_require,ID,ID=<uuid> CMD='<command>')
	$(call vm_require,CMD,ID=<uuid> CMD='<command>')
	$(VM_CLI) exec "$(ID)" -- bash -lc "$$VM_EXEC_CMD"
vm-logs: ## Show VM logs: make vm-logs ID=<uuid> [ARGS='--follow --tail N']
	$(call vm_require,ID,ID=<uuid> [ARGS='--follow --tail N'])
	$(VM_CLI) logs "$(ID)" $(ARGS)
vm-list: ## List all VMs
	$(VM_CLI) list
vm-catalog: ## Print VM install catalog (tools, repos, aux features) as JSON
	$(VM_CLI) catalog
vm-status: ## Show VM status: make vm-status ID=<uuid>
	$(call vm_require,ID,ID=<uuid>)
	$(VM_CLI) status "$(ID)"
vm-rebuild: ## Rebuild from stored vm.yaml: make vm-rebuild ID=<uuid> [FRESH=1]
	$(call vm_require,ID,ID=<uuid> [FRESH=1])
	$(VM_CLI) rebuild "$(ID)" $(if $(filter 1,$(FRESH)),--fresh)
vm-sync: ## Apply config.sync rules over SSH: make vm-sync ID=<uuid>
	$(call vm_require,ID,ID=<uuid>)
	$(VM_CLI) sync "$(ID)"
vm-config: ## Print the vm.yaml of a VM: make vm-config ID=<uuid>
	$(call vm_require,ID,ID=<uuid>)
	$(VM_CLI) config "$(ID)"
vm-cert: ## Generate or print the client cert: make vm-cert ID=<uuid>
	$(call vm_require,ID,ID=<uuid>)
	$(VM_CLI) cert "$(ID)"
vm-snapshot: ## QEMU snapshot: make vm-snapshot ID=<uuid> ACTION=create|delete|list [NAME=<n>]
	$(call vm_require,ID,ID=<uuid> ACTION=create|delete|list [NAME=<name>])
	$(call vm_require,ACTION,ID=<uuid> ACTION=create|delete|list [NAME=<name>])
	$(VM_CLI) snapshot "$(ID)" "$(ACTION)" $(if $(NAME),"$(NAME)")
vm-export: ## Export a QEMU VM bundle: make vm-export ID=<uuid> DEST=<path>
	$(call vm_require,ID,ID=<uuid> DEST=<path>)
	$(call vm_require,DEST,ID=<uuid> DEST=<path>)
	$(VM_CLI) export "$(ID)" "$(DEST)"
vm-import: ## Import a QEMU VM bundle: make vm-import SRC=<path>
	$(call vm_require,SRC,SRC=<path>)
	$(VM_CLI) import "$(SRC)"
vm-autostart: ## systemd user autostart: make vm-autostart ACTION=enable|disable ID=<uuid>
	$(call vm_require,ACTION,ACTION=enable|disable ID=<uuid>)
	$(call vm_require,ID,ACTION=enable|disable ID=<uuid>)
	$(VM_CLI) autostart "$(ACTION)" "$(ID)"

# Delegate host provision to WORKSPACE-GUARD.
.PHONY: provision-host install-host-stack provision-host-preflight
provision-host install-host-stack provision-host-preflight:
	$(MAKE) -C $(GUARD_DIR) $@

# =============================================================================
# Git Hooks
# =============================================================================

.PHONY: install-hooks
install-hooks: ## Install native git hooks (root-only: root-owned, immutable; no user-owned hook path exists)
	if [ "$$(id -u)" != "0" ]; then \
		echo "ERROR: hook installation requires root; there is no user-owned hook installation path." >&2; \
		echo "Run: sudo make install-hooks (or full privileged bootstrap: sudo make init)" >&2; \
		exit 1; \
	fi
	if [ -x $(CI_DIR)/scripts/cleanup-precommit ]; then $(SCRIPT_BASH) $(CI_DIR)/scripts/cleanup-precommit; fi
	$(SCRIPT_BASH) $(CI_DIR)/scripts/reinstall-hooks

.PHONY: install-deps-recursive
install-deps-recursive: ensure-repos ## Install deps in every nested repo
	_failed=0; \
	for repo in $$($(SCRIPT_BASH) $(CI_DIR)/scripts/walk-projects); do \
		echo ""; \
		echo "📦 Installing deps in $$repo..."; \
		$(MAKE) -C "$$repo" install-ci || { echo "❌ Dep install failed in $$repo"; _failed=$$((_failed + 1)); }; \
	done; \
	[ $$_failed -eq 0 ] || { echo "❌ Dep install failed in $$_failed repo(s)"; exit 1; }

.PHONY: install-hooks-recursive
install-hooks-recursive: ## Install hooks in workspace + every nested .git under projects/ (root-only: root-owned, immutable)
	if [ "$$(id -u)" != "0" ]; then \
		echo "ERROR: install-hooks-recursive must run as root for root-owned hooks." >&2; \
		echo "Run: sudo make install-hooks-recursive" >&2; \
		exit 1; \
	fi
	$(MAKE) install-hooks
	_failed=0; \
	echo "🛡  Verifying osv-scanner in sealed CI artifact..."; \
	if [ -x "$(CI_BOOT_BIN)/osv-scanner" ]; then \
		echo "✅ osv-scanner ready"; \
	else \
		echo "❌ osv-scanner missing from $(CI_BOOT_BIN); redeploy WORKSPACE-CI" >&2; _failed=$$((_failed + 1)); \
	fi; \
	for repo in $$($(SCRIPT_BASH) $(CI_DIR)/scripts/walk-projects); do \
		echo ""; \
		echo "🔗 Installing hooks in $$repo..."; \
		if [ ! -f "$$repo/ci-profile.yaml" ]; then \
			echo "ℹ️  Skipping $$repo (no federated ci-profile.yaml)"; \
			continue; \
		fi; \
		( cd "$$repo" && \
		  if [ -x $(CI_DIR)/scripts/cleanup-precommit ]; then $(SCRIPT_BASH) $(CI_DIR)/scripts/cleanup-precommit; fi && \
		  $(SCRIPT_BASH) $(CI_DIR)/scripts/reinstall-hooks ) || { echo "❌ Hook install failed in $$repo"; _failed=$$((_failed + 1)); }; \
	done; \
	[ $$_failed -eq 0 ] || { echo "❌ Hook install failed in $$_failed repo(s)"; exit 1; }

.PHONY: check-hooks
check-hooks: ensure-repos ## Preview generated hooks (dry-run)
	$(SCRIPT_BASH) $(CI_DIR)/scripts/generate-hooks --dry-run

# =============================================================================
# Quality & Test
# =============================================================================

.PHONY: test
test: ## Run tests (delegates to moon for caching)
	$(MOON) run workspace:test

.PHONY: test-opencode-extensions test-moderator test-agent-control-bridge test-todo-timer
test-opencode-extensions: ## Run OpenCode TypeScript plugin tests
	cd workspace/moderator && npm run typecheck && npm test && npm run build
	cd workspace/agent-control-bridge && npm run typecheck && npm test && npm run build
	cd workspace/todo-timer && npm run typecheck && npm test && npm run build

test-moderator: ## Run response moderator TypeScript tests
	cd workspace/moderator && npm run typecheck && npm test && npm run build

test-todo-timer: ## Run todo elapsed timer TypeScript tests
	cd workspace/todo-timer && npm run typecheck && npm test && npm run build

test-agent-control-bridge: ## Run OpenCode agent control bridge TypeScript tests
	cd workspace/agent-control-bridge && npm run typecheck && npm test && npm run build

.PHONY: test-opencode2 test-oc2
test-opencode2: ## Run OpenCode 2.x wrapper, plugin, and gateway auth tests
	cd workspace/opencode2 && npm run typecheck && npm run build && npm test
	$(UV) run python -m pytest tests/unit/scripts/test_opencode2.py tests/unit/scripts/test_opencode2_router.py tests/unit/scripts/test_opencode2_sessions.py -v
	cd projects/WORKSPACE-GATEWAY/res/opencode2-plugin && npm run typecheck && npm run build && npm test
	cd projects/WORKSPACE-GATEWAY/res/scripts/access && bash oc2-provider-config.test.sh
	cd projects/WORKSPACE-PORTAL && npm run test:oc2

test-oc2: test-opencode2

.PHONY: test-e2e
test-e2e: ## Run end-to-end VM integration tests
	$(UV) run python -m pytest tests/e2e/ -v -m e2e --timeout 600

.PHONY: test-e2e-qemu
test-e2e-qemu: ## QEMU poc + persistent + guard + boot posture E2E (set TEST_QEMU_FULL=1 for full-ci)
	$(UV) run python -m pytest tests/e2e/test_vm_qemu_poc.py tests/e2e/test_vm_qemu_persistent.py tests/e2e/test_vm_qemu_guard.py tests/e2e/test_vm_qemu_boot_posture.py -v -m e2e --timeout 3600
	if [ "$${TEST_QEMU_FULL:-0}" = "1" ]; then \
		$(UV) run python -m pytest tests/e2e/test_vm_qemu_full_ci.py -v -m e2e --timeout 3600; \
	fi

.PHONY: test-e2e-qemu-full
test-e2e-qemu-full: ## QEMU poc + persistent + full-ci + guard + boot posture (authoritative, slow)
	$(UV) run python -m pytest tests/e2e/test_vm_qemu_poc.py tests/e2e/test_vm_qemu_persistent.py tests/e2e/test_vm_qemu_full_ci.py tests/e2e/test_vm_qemu_guard.py tests/e2e/test_vm_qemu_boot_posture.py -v -m e2e --timeout 3600

.PHONY: test-vm-guard
test-vm-guard: ## Authoritative WORKSPACE-GUARD gate in QEMU guest
	$(UV) run python -m pytest tests/e2e/test_vm_qemu_guard.py -v -m e2e --timeout 3600

.PHONY: test-vm-boot-posture
test-vm-boot-posture: ## Rehearse bpf LSM + lockdown cmdline in QEMU guest before host restart
	$(UV) run python -m pytest tests/e2e/test_vm_qemu_boot_posture.py -v -s -m e2e --timeout 3600

.PHONY: test-vm-shell-guard
test-vm-shell-guard: ## Authoritative shell-guard gate in QEMU guest
	$(UV) run python -m pytest tests/e2e/test_vm_qemu_shell_guard.py -v -s -m e2e --timeout 900

.PHONY: test-vm-persistent
test-vm-persistent: ## Persistent QEMU lifecycle, rebuild, snapshot, export, import
	$(UV) run python -m pytest tests/e2e/test_vm_qemu_persistent.py -v -m e2e --timeout 3600

.PHONY: test-authoritative
test-authoritative: test-e2e-qemu-full ## Pre-release QEMU + guard checklist

.PHONY: clean-qemu-e2e
clean-qemu-e2e: ## Remove orphaned QEMU per-VM overlays (keeps .vms/_base/)
	$(UV) run python -m tests.e2e.cleanup_qemu_vms

.PHONY: lint
lint: ## Run linters (delegates to moon for caching)
	$(MOON) run workspace:lint

.PHONY: type-check
type-check: ## Run type checker (delegates to moon for caching)
	$(MOON) run workspace:type-check

.PHONY: check
check: ## Run all checks (lint + type-check + test, with caching)
	$(MOON) run workspace:check

.PHONY: check-push
check-push: ## Pre-push gate: lint + type-check + test (single pass)
	export PATH="/usr/bin:$$PATH"; \
	$(MOON) run workspace:lint && $(MOON) run workspace:type-check && $(MOON) run workspace:test

.PHONY: dead-code
dead-code: ## Run AST-based dead code analysis (delegates to moon for caching)
	$(MOON) run workspace:dead-code

# Private implementation targets: invoked by moon's command: field.
# Not part of the contract; do not call directly.

.PHONY: _lint-impl
_lint-impl: install-package
ifdef CI
	$(UV) run ruff check --config $(CI_RUFF) .
	$(UV) run ruff format --config $(CI_RUFF) --check .
else
	$(UV) run ruff check --config $(CI_RUFF) --fix .
	$(UV) run ruff format --config $(CI_RUFF) .
endif

.PHONY: _type-check-impl
_type-check-impl: install-package
	MYPYPATH=".:projects/WORKSPACE-DATAOPS" $(UV) run mypy --config-file $(CI_MYPY) workspace

.PHONY: _test-impl
_test-impl: install-package
	$(UV) run pytest tests/unit tests/integration -v --timeout=30
	$(MAKE) test-opencode-extensions

.PHONY: _dead-code-impl
_dead-code-impl: install-package
	$(UV) run ruff check --select F401,F811 --config $(CI_RUFF) .

# =============================================================================
# Update & Maintenance
# =============================================================================

.PHONY: update
update: ## Update workspace via moon - walks every project topologically (^:update)
	TMP_WS=$$(mktemp) && \
	awk -f workspace/scripts/filter_moon_workspace.awk .moon/workspace.yml > "$$TMP_WS" && \
	MOON_WORKSPACE="$$TMP_WS" moon run :update; \
	RET=$$?; rm -f "$$TMP_WS"; exit $$RET

.PHONY: update-oc
update-oc: require-non-root ## Update opencode in the checkout-owned platform boot directory
	$(SCRIPT_BASH) workspace/scripts/bootstrap/bootstrap_opencode.sh

SHARD_BACKUP_DIR ?= /mnt/ws-backup

.PHONY: rotate-shard
rotate-shard: ## Back up this repo's OpenCode DB shard to ws-backup and create a fresh shard
	$(SCRIPT_BASH) workspace/scripts/rotate-opencode-shard.sh \
		--repo-root "$(patsubst %/,%,$(MAKEFILE_DIR))" \
		--backup-dir "$(SHARD_BACKUP_DIR)"

.PHONY: ocb build-ocb
ocb: build-ocb ## Optional source build alias; leaves npm-installed 'oc' untouched
build-ocb: ## Build opencode from source with the package version and latest channel
	if [ "$$(id -u)" != "0" ]; then \
		echo "ERROR: build-ocb needs root (bun lifecycle scripts are blocked by the shell guard for non-root): sudo make ocb" >&2; \
		exit 1; \
	fi
	_agent_home="$$(if [ -n "$${SUDO_USER:-}" ]; then getent passwd "$$SUDO_USER" | cut -d: -f6; else printf '%s' "$$HOME"; fi)"; \
	echo "🔨 Building opencode from source (beta / ocb) ..."; \
	HOME="$$_agent_home" bash scripts/setup/build-opencode.sh; \
	_st=$$?; \
	if [ $$_st -eq 0 ]; then \
		ln -sf "$${PWD}/workspace/scripts/bin/ocb" ".boot-linux/bin/ocb"; \
		echo "✅ ocb symlinked to .boot-linux/bin/ocb"; \
	fi; \
	exit $$_st

.PHONY: update-deps
update-deps: ## Update Python dependencies only
	echo "🔄 Updating Python dependencies..."
	$(UV) update

.PHONY: uninstall
uninstall: ## Uninstall workspace
	echo "🗑️  Uninstalling workspace..."
	$(UV) pip uninstall workspace -y

# =============================================================================
# Context Rules & Assistant Hooks
# =============================================================================

.PHONY: rules
rules: ## List context rules and redeploy plugin
	bash workspace/scripts/bin/rules list

.PHONY: rules-add
rules-add: ## Add rule - make rules-add REGEX="pattern" RULE="instruction"
	test -n "$$REGEX" || { echo "ERROR: REGEX required" >&2; exit 1; }
	test -n "$$RULE" || { echo "ERROR: RULE required" >&2; exit 1; }
	bash workspace/scripts/bin/rules add -r "$$REGEX" -t "$$RULE"

.PHONY: rules-delete
rules-delete: ## Delete rule - make rules-delete NUM=3
	test -n "$$NUM" || { echo "ERROR: NUM required" >&2; exit 1; }
	bash workspace/scripts/bin/rules delete "$$NUM"

.PHONY: rules-update
rules-update: ## Update rule - make rules-update NUM=3 REGEX="pattern" RULE="instruction"
	test -n "$$NUM" || { echo "ERROR: NUM required" >&2; exit 1; }
	test -n "$$REGEX" || { echo "ERROR: REGEX required" >&2; exit 1; }
	test -n "$$RULE" || { echo "ERROR: RULE required" >&2; exit 1; }
	bash workspace/scripts/bin/rules update "$$NUM" -r "$$REGEX" -t "$$RULE"

.PHONY: hooks
hooks: ## List assistant response hooks and redeploy plugin
	bash workspace/scripts/bin/rules hooks

.PHONY: hooks-add
hooks-add: ## Add hook - make hooks-add REGEX="pattern" RULE="instruction"
	test -n "$$REGEX" || { echo "ERROR: REGEX required" >&2; exit 1; }
	test -n "$$RULE" || { echo "ERROR: RULE required" >&2; exit 1; }
	bash workspace/scripts/bin/rules hooks add -r "$$REGEX" -t "$$RULE"

.PHONY: hooks-delete
hooks-delete: ## Delete hook - make hooks-delete NUM=3
	test -n "$$NUM" || { echo "ERROR: NUM required" >&2; exit 1; }
	bash workspace/scripts/bin/rules hooks delete "$$NUM"

.PHONY: hooks-update
hooks-update: ## Update hook - make hooks-update NUM=3 REGEX="pattern" RULE="instruction"
	test -n "$$NUM" || { echo "ERROR: NUM required" >&2; exit 1; }
	test -n "$$REGEX" || { echo "ERROR: REGEX required" >&2; exit 1; }
	test -n "$$RULE" || { echo "ERROR: RULE required" >&2; exit 1; }
	bash workspace/scripts/bin/rules hooks update "$$NUM" -r "$$REGEX" -t "$$RULE"

# =============================================================================
# Utility
# =============================================================================

.PHONY: clean
clean: ## Clean build artifacts
	echo "🧹 Cleaning build artifacts..."
	rm -rf build/
	rm -rf dist/
	rm -rf *.egg-info/
	find . -type d -name __pycache__ -exec rm -rf {} +
	find . -type f -name "*.pyc" -delete

.PHONY: scaffold-recursive
scaffold-recursive: ensure-repos ## Scaffold quality_exceptions.yaml in every strict-tier repo
	$(SCRIPT_BASH) $(CI_DIR)/scripts/walk-projects | while IFS= read -r repo; do \
		_tier=$$($(SCRIPT_BASH) -c "source $(CI_DIR)/lib/checks_quality.sh && \
			ci_resolve_tier '$$repo' \
			'$(CURDIR)/workspace/config/project_enforcement.yaml'"); \
		if [ -z "$$_tier" ]; then _tier=strict; fi; \
		if [ "$$_tier" != "strict" ]; then continue; fi; \
		if [ ! -f "$$repo/quality_exceptions.yaml" ]; then \
			pname=$$(basename "$$repo"); \
			sed "s/__PROJECT_NAME__/$$pname/" \
				$(CI_DIR)/templates/quality_exceptions.template.yaml \
				> "$$repo/quality_exceptions.yaml"; \
			echo "📝 Scaffolded $$repo/quality_exceptions.yaml (tier=strict)"; \
		fi; \
	done

.PHONY: check-compliance-recursive
check-compliance-recursive: ensure-repos ## Audit every nested repo for CI contract compliance
	_failed=0; \
	$(SCRIPT_BASH) $(CI_DIR)/scripts/walk-projects | while IFS= read -r repo; do \
		echo ""; \
		echo "═══ Compliance: $$repo ═══"; \
		$(SCRIPT_BASH) -c "source $(CI_DIR)/lib/checks.sh && ci_compliance_score '$$repo'" \
			|| _failed=$$((_failed + 1)); \
	done; \
	[ $$_failed -eq 0 ]

# =============================================================================
# OpenVPN Host Client
# =============================================================================
-include Makefile.vpn

# =============================================================================
# LlamaServer
# =============================================================================
-include Makefile.llamaserver

# =============================================================================
# Llamafile
# =============================================================================
-include Makefile.llamafile
