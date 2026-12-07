"""Post-boot guest provisioning: selective rsync + make install-ci."""

from __future__ import annotations

import os
import shlex
import subprocess
import time
from collections.abc import Callable
from pathlib import Path

from workspace.cli import process as proc
from workspace.cli.vm_provision_spec import (
    AUX_DEFAULTS_NAME,
    CHECKOUT_PATHS,
    INSTALL_DEFAULTS_NAME,
    InstallFiles,
    ProvisionSpec,
    build_provision_spec,
    install_ci_command,
    staging_commands,
)
from workspace.types.vm import VM_INSTALL_ROOT, VMConfig

_GUEST_ROOT = VM_INSTALL_ROOT
_CI_ROOT = "/opt/workspace-ci"
_RO_MOUNT = "/mnt/workspace-ro"
_DEFAULT_TIMEOUT = 3600
_GUEST_INSTALL_DEFAULTS = f"{_GUEST_ROOT}/{INSTALL_DEFAULTS_NAME}"
_GUEST_AUX_DEFAULTS = f"{_GUEST_ROOT}/{AUX_DEFAULTS_NAME}"

# The guard profile runs only the guard build, not install-ci.
_GUARD_REPO_IDS = frozenset({"workspace-guard", "workspace-ci"})
_GUARD_EXTRA_PATHS = ("scripts/e2e/",)


class _SshSession:
    __slots__ = ("key", "port")

    def __init__(self, port: int, key: Path) -> None:
        self.port = port
        self.key = key


def provision_guest(
    *,
    cfg: VMConfig,
    vm_dir: Path,
    ssh_port: int,
    ssh_key: Path,
    install_files: InstallFiles,
) -> None:
    """Rsync workspace into guest disk and run install-ci when configured."""
    profile = cfg.isolation.qemu.provision
    if profile == "none":
        return

    timeout = int(os.environ.get("QEMU_PROVISION_TIMEOUT", str(_DEFAULT_TIMEOUT)))
    log_path = vm_dir / "provision.log"
    log_lines: list[str] = []

    def _log(line: str) -> None:
        log_lines.append(line)
        log_path.write_text("\n".join(log_lines) + "\n")

    ssh = _SshSession(ssh_port, ssh_key)
    ro_timeout = int(os.environ.get("QEMU_RO_MOUNT_TIMEOUT", "600"))
    _wait_ro_mount(ssh, timeout=ro_timeout, log=_log)

    rsync_script = _build_rsync_script(profile, cfg.components)
    _ssh_run(ssh, rsync_script, timeout=timeout, log=_log)

    _scp_file(ssh, install_files.install_defaults, Path(_GUEST_INSTALL_DEFAULTS))
    _scp_file(ssh, install_files.aux_defaults, Path(_GUEST_AUX_DEFAULTS))

    if os.environ.get("QEMU_RSYNC_BOOT", "0") == "1":
        boot_rsync = _build_boot_rsync_script()
        _ssh_run(ssh, boot_rsync, timeout=600, log=_log)

    install_script = _build_install_script(profile, cfg.extra_apt)
    _ssh_run(ssh, install_script, timeout=timeout, log=_log)
    if profile == "guard":
        _ssh_run(ssh, _build_guard_trust_script(), timeout=600, log=_log)
    _log("provision: complete")


def _wait_ro_mount(
    ssh: _SshSession,
    *,
    timeout: int,
    log: Callable[[str], None],
) -> None:
    deadline = time.monotonic() + timeout
    probe = f"test -f {_RO_MOUNT}/Makefile"
    while time.monotonic() < deadline:
        result = _ssh_run(ssh, probe, timeout=30, log=log, raise_on_error=False)
        if result.returncode == 0:
            log(f"provision: {_RO_MOUNT} ready")
            return
        time.sleep(5)
    msg = f"provision: timed out waiting for {_RO_MOUNT}"
    raise TimeoutError(msg)


def _spec_for_profile(profile: str, components: list[str]) -> ProvisionSpec:
    spec = build_provision_spec(components)
    if profile != "guard":
        return spec
    return ProvisionSpec(
        checkout_paths=(*CHECKOUT_PATHS, *_GUARD_EXTRA_PATHS),
        repos=tuple(r for r in spec.repos if r.id in _GUARD_REPO_IDS),
    )


def _build_rsync_script(profile: str, components: list[str]) -> str:
    spec = _spec_for_profile(profile, components)
    lines = [
        "set -euo pipefail",
        *staging_commands(spec, _RO_MOUNT, _GUEST_ROOT, sudo=True),
        f"sudo chown -R workspace:workspace {_GUEST_ROOT}",
    ]
    if profile == "guard":
        policy_dir = f"{_GUEST_ROOT}/projects/WORKSPACE-GUARD/config"
        lines.append(
            f"sudo find {policy_dir} -type f -name '*.yaml' "
            "-exec chown root:root {} +"
        )
    return "\n".join(lines) + "\n"


def _build_boot_rsync_script() -> str:
    return (
        "set -euo pipefail\n"
        f'if [ -d "{_RO_MOUNT}/.boot-linux" ]; then\n'
        f'  sudo mkdir -p "{_GUEST_ROOT}/.boot-linux"\n'
        f'  sudo rsync -a "{_RO_MOUNT}/.boot-linux/" "{_GUEST_ROOT}/.boot-linux/"\n'
        "fi\n"
    )


def _build_guard_trust_script() -> str:
    return (
        "set -euo pipefail\n"
        f"sudo chown -R root:root {_GUEST_ROOT}\n"
        f"sudo chmod -R go-w {_GUEST_ROOT}\n"
    )


def _build_install_script(profile: str, extra_apt: list[str]) -> str:
    lines = [
        "set -euo pipefail",
        f'export CI_WORKSPACE_ROOT="{_GUEST_ROOT}"',
    ]
    if profile == "full-ci":
        playwright = f"{_GUEST_ROOT}/.boot-linux/playwright-browsers"
        lines.append(f'export PLAYWRIGHT_BROWSERS_PATH="{playwright}"')
        lines.append(f"mkdir -p {_GUEST_ROOT}/.boot-linux/bin")
        lines.append(
            f"ln -sfn {_CI_ROOT}/.boot-linux/node-env "
            f"{_GUEST_ROOT}/.boot-linux/node-env"
        )
        lines.extend(
            [
                f"ln -sfn {_CI_ROOT}/.boot-linux/bin/{name} "
                f"{_GUEST_ROOT}/.boot-linux/bin/{name}"
                for name in ("uv", "node", "npm")
            ]
        )
    if extra_apt:
        pkgs = " ".join(shlex.quote(p) for p in extra_apt)
        lines.append(
            "sudo apt-get update -qq && "
            f"sudo apt-get install -y --no-install-recommends {pkgs}"
        )
    lines.extend([f'cd "{_GUEST_ROOT}"', "make init"])
    if profile == "guard":
        lines.append(
            "sudo make -C projects/WORKSPACE-GUARD build-shell-guard build-guard"
        )
        lines.append(
            "sudo env CARGO_HOME=/tmp/workspace-guard-cargo-0 "
            f"RUSTUP_HOME={_CI_ROOT}/.boot-linux/rust "
            f"PATH={_CI_ROOT}/.boot-linux/bin:$PATH "
            "cargo build --manifest-path projects/WORKSPACE-GUARD/Cargo.toml"
        )
    if profile != "guard":
        lines.append(
            install_ci_command(
                _GUEST_INSTALL_DEFAULTS, _GUEST_AUX_DEFAULTS, _GUEST_ROOT
            )
        )
    return "\n".join(lines) + "\n"


def _scp_file(ssh: _SshSession, local: Path, remote: Path) -> None:
    proc.run(
        [
            "scp",
            "-i",
            str(ssh.key),
            "-o",
            "StrictHostKeyChecking=no",
            "-o",
            "UserKnownHostsFile=/dev/null",
            "-P",
            str(ssh.port),
            str(local),
            f"workspace@127.0.0.1:{remote}",
        ],
    )


def _ssh_run(
    ssh: _SshSession,
    remote_script: str,
    *,
    timeout: int,
    log: Callable[[str], None],
    raise_on_error: bool = True,
) -> subprocess.CompletedProcess[str]:
    log(f"provision: ssh ({len(remote_script)} byte script)")
    result = proc.run_result(
        [
            "ssh",
            "-i",
            str(ssh.key),
            "-o",
            "StrictHostKeyChecking=no",
            "-o",
            "UserKnownHostsFile=/dev/null",
            "-p",
            str(ssh.port),
            "workspace@127.0.0.1",
            "bash",
            "-s",
        ],
        input=remote_script,
        capture_output=True,
        text=True,
        timeout=timeout,
    )
    if result.stdout:
        log(result.stdout.rstrip())
    if result.stderr:
        log(result.stderr.rstrip())
    if raise_on_error and result.returncode != 0:
        raise subprocess.CalledProcessError(
            result.returncode,
            result.args,
            output=result.stdout,
            stderr=result.stderr,
        )
    return result
