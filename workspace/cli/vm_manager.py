"""VM lifecycle - create and rebuild agent environments."""

from __future__ import annotations

import subprocess
import sys
from pathlib import Path

import yaml

from workspace.cli.hypervisor.factory import get_backend
from workspace.cli.hypervisor.qemu_backend import QemuBackend
from workspace.cli.vm_aux import aux_issues
from workspace.cli.vm_build import (
    _build_context,
    _build_context_inputs,
    _build_run_args,
    _ensure_volume,
    _generate_companion_files,
    _post_run_inspect,
    _render_and_build,
    _stage_vpn_assets,
)
from workspace.cli.vm_core import (
    _VMS_DIR,
    _ensure_podman_machine,
    _podman_argv,
    _remove_hosts_entry,
    _wait_healthy,
)
from workspace.cli.vm_provision_spec import (
    MissingHostRepoError,
    build_provision_spec,
    missing_host_repos,
    write_install_files,
)
from workspace.cli.vm_ssh_keys import (
    create_runtime_secrets,
    remove_runtime_secrets,
    resolve_ssh_files,
)
from workspace.cli.vpn_core import find_workspace_root
from workspace.cli.vpn_netns import ensure_vpn_netns
from workspace.scripts.bootstrap_aux_defs import load_registry
from workspace.scripts.bootstrap_component_defs import get_component_by_name
from workspace.types.vm import VMConfig

# Every Podman image enables opencode.service (Dockerfile.vm.j2).
VM_REQUIRED_COMPONENT = "opencode"


def unknown_components(names: list[str]) -> list[str]:
    """Names the installer cannot resolve (it would abort mid-build)."""
    return [n for n in names if get_component_by_name(n) is None]


def install_issues(cfg: VMConfig, root: Path) -> list[str]:
    """Every reason the guest install would fail. Checked before any build."""
    issues: list[str] = []
    if (
        cfg.isolation.backend == "podman"
        and VM_REQUIRED_COMPONENT not in cfg.components
    ):
        issues.append(
            f"component {VM_REQUIRED_COMPONENT} is required (the VM runs its service)"
        )
    unknown = unknown_components(cfg.components)
    if unknown:
        issues.append(
            f"unknown component(s): {', '.join(unknown)} (run: make vm-catalog)"
        )
    issues.extend(aux_issues(cfg.aux, load_registry()))
    if not unknown:
        missing = missing_host_repos(build_provision_spec(cfg.components), root)
        if missing:
            issues.append(str(MissingHostRepoError(missing)))
    return issues


def _require_valid_install(cfg: VMConfig) -> None:
    issues = install_issues(cfg, find_workspace_root())
    if issues:
        for issue in issues:
            print(f"vm: {issue}", file=sys.stderr)
        sys.exit(1)


def create(config_path: str) -> None:
    cfg = VMConfig.model_validate(yaml.safe_load(Path(config_path).read_text()))
    _require_valid_install(cfg)
    get_backend(cfg).create(config_path, cfg)


def rebuild(uuid_str: str, *, fresh: bool = False) -> None:
    vm_yaml = _VMS_DIR / uuid_str / "vm.yaml"
    if not vm_yaml.exists():
        print(f"vm: no vm.yaml found for VM '{uuid_str}'", file=sys.stderr)
        sys.exit(1)
    cfg = VMConfig.model_validate(yaml.safe_load(vm_yaml.read_text()))
    _require_valid_install(cfg)
    if cfg.isolation.backend == "qemu":
        backend = get_backend(cfg)
        if not isinstance(backend, QemuBackend):
            msg = f"qemu backend expected, got {type(backend).__name__}"
            raise TypeError(msg)
        backend.rebuild(uuid_str, fresh=fresh)
        print(f"VM {uuid_str} rebuilt")
        return

    _ensure_podman_machine()
    vm_dir = _VMS_DIR / uuid_str
    password = (vm_dir / "password").read_text().strip()
    ssh_files = resolve_ssh_files(cfg)

    try:
        subprocess.run(
            _podman_argv("rm", "-f", "--time", "1", uuid_str),
            capture_output=True,
            text=True,
            timeout=30,
            check=True,
        )
    except subprocess.CalledProcessError as exc:
        sys.stderr.write(f"vm: podman rm failed rc={exc.returncode}: {exc.stderr}\n")
        raise
    _remove_hosts_entry(uuid_str)

    install_files = write_install_files(vm_dir, cfg)
    staged_vpn = _stage_vpn_assets(vm_dir, cfg)
    context = _build_context(
        cfg,
        password,
        vm_dir,
        _build_context_inputs(install_files, ssh_files, staged_vpn),
    )
    _generate_companion_files(vm_dir, cfg, context)
    _render_and_build(uuid_str, vm_dir, context, ssh_files)
    # Re-read keys from the host; drop secrets for files no longer listed.
    remove_runtime_secrets(uuid_str)
    create_runtime_secrets(uuid_str, ssh_files)

    for suffix in ("workspace", "transcripts", "cache"):
        _ensure_volume(f"{uuid_str}-{suffix}")

    if (
        cfg.network.mode == "openvpn"
        and cfg.network.vpn_type == "netns"
        and sys.platform != "darwin"
    ):
        ensure_vpn_netns(cfg, find_workspace_root())
    subprocess.run(_build_run_args(cfg, uuid_str, ssh_files), check=True)
    _post_run_inspect(uuid_str, vm_dir, cfg)
    _wait_healthy(uuid_str)
    print(f"VM {uuid_str} rebuilt")
