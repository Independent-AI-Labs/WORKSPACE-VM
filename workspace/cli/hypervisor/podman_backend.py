"""Podman isolation backend: existing rootless container path."""

from __future__ import annotations

import shutil
import subprocess
import sys
from pathlib import Path

from workspace.cli.utils.uuid_utils import uuid7
from workspace.cli.vm_build import (
    _build_context,
    _build_context_inputs,
    _build_run_args,
    _ensure_bridge_network,
    _generate_companion_files,
    _post_run_inspect,
    _pre_copy_files,
    _render_and_build,
    _stage_vpn_assets,
)
from workspace.cli.vm_core import (
    _CERTS_SCRIPT,
    _VMS_DIR,
    _ensure_podman_machine,
    _generate_password,
    _podman,
    _podman_argv,
    _remove_hosts_entry,
    _wait_healthy,
)
from workspace.cli.vm_provision_spec import write_install_files
from workspace.cli.vm_ssh_keys import (
    create_runtime_secrets,
    remove_runtime_secrets,
    resolve_ssh_files,
)
from workspace.cli.vpn_core import find_workspace_root
from workspace.cli.vpn_netns import ensure_vpn_netns
from workspace.types.vm import VM_IMAGE_PREFIX, VMConfig

# `podman volume exists` exits 1 when the volume is absent. Any other non-zero
# exit is a real failure and is reported, not treated as absence.
_VOLUME_ABSENT_RC = 1


def _remove_volume(volume_name: str) -> None:
    try:
        subprocess.run(
            _podman_argv("volume", "rm", "-f", volume_name),
            capture_output=True,
            text=True,
            check=True,
        )
    except subprocess.CalledProcessError as exc:
        if exc.stderr:
            sys.stderr.write(exc.stderr)


def _purge_volumes(uuid: str) -> None:
    for suffix in ("workspace", "transcripts", "cache"):
        _remove_volume(f"{uuid}-{suffix}")


def _rollback_step(args: list[str]) -> None:
    """Run one rollback removal; report (never hide) a failure, keep going."""
    try:
        subprocess.run(args, capture_output=True, text=True, check=True)
    except subprocess.CalledProcessError as exc:
        detail = (exc.stderr or "").strip() or f"rc={exc.returncode}"
        sys.stderr.write(f"vm: rollback: {' '.join(args)}: {detail}\n")


def _volume_exists(volume: str) -> bool:
    """`volume exists` reports absence as rc 1; any other failure is reported."""
    try:
        subprocess.run(
            _podman_argv("volume", "exists", volume),
            capture_output=True,
            check=True,
        )
    except subprocess.CalledProcessError as exc:
        if exc.returncode == _VOLUME_ABSENT_RC:
            return False
        detail = (exc.stderr or "").strip() or f"rc={exc.returncode}"
        sys.stderr.write(f"vm: rollback: volume exists {volume}: {detail}\n")
        return False
    return True


def _rollback_create(uuid: str, vm_dir: Path) -> None:
    """Undo a partial create: container, image, volumes, hosts entry, vm_dir."""
    sys.stderr.write(f"vm: create failed, rolling back {uuid}\n")
    try:
        _rollback_step(_podman_argv("rm", "-f", "--ignore", uuid))
        _rollback_step(
            _podman_argv("rmi", "-f", "--ignore", f"{VM_IMAGE_PREFIX}:{uuid}")
        )
        for suffix in ("workspace", "transcripts", "cache"):
            volume = f"{uuid}-{suffix}"
            if _volume_exists(volume):
                _rollback_step(_podman_argv("volume", "rm", "-f", volume))
        try:
            remove_runtime_secrets(uuid)
        except subprocess.CalledProcessError as exc:
            sys.stderr.write(
                f"vm: rollback: SSH secrets of {uuid}: rc={exc.returncode}\n"
            )
    finally:
        _remove_hosts_entry(uuid)
        shutil.rmtree(vm_dir)


class PodmanBackend:
    """Rootless OCI containers via existing vm_build pipeline."""

    def backend_name(self) -> str:
        return "podman"

    def create(self, config_path: str, cfg: VMConfig) -> None:
        _ensure_podman_machine()
        uuid_str = uuid7()
        vm_dir = _VMS_DIR / uuid_str
        vm_dir.mkdir(parents=True, exist_ok=True)
        try:
            self._provision(uuid_str, vm_dir, config_path, cfg)
        except BaseException:
            # Partial create (failed build/run/healthcheck, or interrupt):
            # leave no orphan container, image, volumes or .vms/<uuid> dir.
            _rollback_create(uuid_str, vm_dir)
            raise

    def _provision(
        self, uuid_str: str, vm_dir: Path, config_path: str, cfg: VMConfig
    ) -> None:
        (vm_dir / "certs").mkdir(exist_ok=True)

        password = _generate_password()
        (vm_dir / "password").write_text(password)
        shutil.copy2(config_path, vm_dir / "vm.yaml")

        install_files = write_install_files(vm_dir, cfg)

        ssh_files = resolve_ssh_files(cfg)
        staged_vpn = _stage_vpn_assets(vm_dir, cfg)
        context = _build_context(
            cfg,
            password,
            vm_dir,
            _build_context_inputs(install_files, ssh_files, staged_vpn),
        )
        _generate_companion_files(vm_dir, cfg, context)
        _render_and_build(uuid_str, vm_dir, context, ssh_files)
        create_runtime_secrets(uuid_str, ssh_files)

        _podman("volume", "create", f"{uuid_str}-workspace")
        _podman("volume", "create", f"{uuid_str}-transcripts")
        _podman("volume", "create", f"{uuid_str}-cache")
        _pre_copy_files(cfg, uuid_str)
        subprocess.run(
            ["bash", str(_CERTS_SCRIPT), uuid_str, str(vm_dir / "certs")],
            check=True,
        )
        _ensure_bridge_network(cfg)
        if (
            cfg.network.mode == "openvpn"
            and cfg.network.vpn_type == "netns"
            and sys.platform != "darwin"
        ):
            ensure_vpn_netns(cfg, find_workspace_root())
        subprocess.run(_build_run_args(cfg, uuid_str, ssh_files), check=True)
        _post_run_inspect(uuid_str, vm_dir, cfg)
        _wait_healthy(uuid_str)

        print(f"VM {uuid_str} created")
        print(f"  UUID:     {uuid_str}")
        print("  Backend:  podman")
        print(f"  Password: {password}")
        if cfg.network.mode == "bridge":
            print(f"  URL:      https://{uuid_str}.vm.local:443")
        print(f"  Cert:     {vm_dir / 'certs' / 'client.crt'}")

    def start(self, uuid: str) -> None:
        _podman("start", uuid)

    def stop(self, uuid: str) -> None:
        _podman("stop", uuid)

    def destroy(self, uuid: str, *, purge: bool = False) -> None:
        state = self.status(uuid).get("state")
        if state == "running":
            _podman("rm", "-f", uuid)
        elif state == "absent":
            # A create that died before `podman run` (or a store reset) leaves
            # only the VM dir; there is no container to remove.
            sys.stderr.write(f"vm: delete: no container for {uuid}\n")
        else:
            _podman("rm", uuid)
        try:
            subprocess.run(
                _podman_argv("rmi", "-f", f"{VM_IMAGE_PREFIX}:{uuid}"),
                capture_output=True,
                text=True,
                check=True,
            )
        except subprocess.CalledProcessError as exc:
            if exc.stderr:
                sys.stderr.write(exc.stderr)
        # SSH keys are VM-bound: removed with the container, not only on purge.
        remove_runtime_secrets(uuid)
        _remove_hosts_entry(uuid)
        if purge:
            _purge_volumes(uuid)
            vm_dir = _VMS_DIR / uuid
            if vm_dir.is_dir():
                shutil.rmtree(vm_dir)

    def exec(self, uuid: str, cmd: list[str]) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            _podman_argv("exec", uuid, *cmd),
            capture_output=True,
            text=True,
            check=True,
        )

    def ssh_endpoint(self, uuid: str) -> tuple[str, int]:
        msg = f"ssh_endpoint not applicable to podman backend (uuid={uuid})"
        raise NotImplementedError(msg)

    def status(self, uuid: str) -> dict[str, str]:
        fmt = "{{.State.Running}}"
        try:
            running = _podman("inspect", "-f", fmt, uuid, quiet=True).stdout.strip()
        except subprocess.CalledProcessError:
            # No such container (e.g. stale .vms dir after a store reset):
            # report absent rather than crashing the whole listing.
            return {"state": "absent", "backend": "podman"}
        state = "running" if running == "true" else "stopped"
        return {"state": state, "backend": "podman"}
