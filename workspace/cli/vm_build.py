"""VM build pipeline - Dockerfile rendering, podman build, run, and inspection."""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
from collections.abc import Mapping
from pathlib import Path
from typing import NamedTuple

from workspace.cli.vm_core import (
    _DEPLOYED_CI_ROOT,
    _PODMAN_BUILD_TIMEOUT,
    _config_sha256,
    _generate_dockerignore,
    _podman,
    _podman_argv,
    _podman_binary,
    _render_template,
)
from workspace.cli.vm_provision_spec import (
    InstallFiles,
    build_provision_spec,
    guest_boot_node_commands,
    install_ci_command,
    require_host_repos,
    staging_commands,
)
from workspace.cli.vm_ssh_keys import (
    SSHFile,
    agent_forwarding_available,
    build_key_ids,
    build_secret_args,
    runtime_secret_args,
)
from workspace.cli.vpn_core import find_workspace_root, validate_ovpn
from workspace.types.vm import (
    VM_CONTAINER_HOME,
    VM_CONTAINER_USER,
    VM_IMAGE_PREFIX,
    VM_INSTALL_ROOT,
    VM_LABEL_PREFIX,
    VMConfig,
)


class _VMExecError(RuntimeError):
    """Host PID or IP inspection failed for a VM."""

    def __init__(self, detail: str | None) -> None:
        super().__init__(f"podman inspect failed: {detail}")


class _InvalidUIDError(RuntimeError):
    """id -u returned a non-numeric UID."""


class _VPNAssetStagingError(RuntimeError):
    """VPN config staging failed before image build."""

    def __init__(self, detail: str) -> None:
        super().__init__(detail)


class _BuildContextInputs(NamedTuple):
    install_files: InstallFiles
    ssh_files: list[SSHFile]
    staged_vpn_assets: Mapping[str, str]


def _build_context_inputs(
    install_files: InstallFiles,
    ssh_files: list[SSHFile],
    staged_vpn_assets: Mapping[str, str] | None = None,
) -> _BuildContextInputs:
    return _BuildContextInputs(
        install_files=install_files,
        ssh_files=ssh_files,
        staged_vpn_assets=staged_vpn_assets or {"vpn_config": "", "vpn_auth": ""},
    )


class _VPNConfigMissing(_VPNAssetStagingError):
    def __init__(self, path: Path) -> None:
        super().__init__(f"VPN config not found: {path}")


class _VPNConfigInvalid(_VPNAssetStagingError):
    def __init__(self, path: Path) -> None:
        super().__init__(f"invalid OpenVPN config: {path}")


class _VPNAuthMissing(_VPNAssetStagingError):
    def __init__(self, path: Path) -> None:
        super().__init__(f"VPN auth file not found: {path}")


def _get_uid() -> str:
    result = subprocess.run(
        ["id", "-u"],
        capture_output=True,
        text=True,
        check=True,
    )
    uid = result.stdout.strip()
    if not uid or not uid.isdigit():
        raise _InvalidUIDError
    return uid


def _resolve_vpn_host_path(path_str: str, workspace_root: Path) -> Path:
    expanded = Path(os.path.expanduser(path_str))
    if expanded.is_absolute():
        return expanded.resolve()
    return (workspace_root / expanded).resolve()


def _stage_vpn_assets(vm_dir: Path, cfg: VMConfig) -> dict[str, str]:
    """Copy VPN files into the VM build directory (the build context).

    Returns context-relative COPY sources.
    """
    if not (cfg.network.mode == "openvpn" and cfg.network.vpn_type == "container"):
        return {"vpn_config": "", "vpn_auth": ""}

    workspace_root = Path.cwd().resolve()
    src = _resolve_vpn_host_path(cfg.network.vpn_config, workspace_root)
    if not src.is_file():
        raise _VPNConfigMissing(src)
    if not validate_ovpn(src):
        raise _VPNConfigInvalid(src)

    shutil.copy2(src, vm_dir / "client.ovpn")
    staged: dict[str, str] = {"vpn_config": "client.ovpn", "vpn_auth": ""}

    if cfg.network.vpn_auth:
        auth_src = _resolve_vpn_host_path(cfg.network.vpn_auth, workspace_root)
        if not auth_src.is_file():
            raise _VPNAuthMissing(auth_src)
        shutil.copy2(auth_src, vm_dir / "auth.txt")
        staged["vpn_auth"] = "auth.txt"

    return staged


def _derive_network_flags(config: VMConfig) -> list[str]:
    flags: list[str] = []
    mode = config.network.mode
    if mode == "none":
        flags.extend(["--network", "none"])
    elif mode == "bridge":
        flags.extend(["--network", config.network.network_name])
    elif mode == "host":
        flags.extend(["--network", "host"])
    elif mode == "openvpn":
        if config.network.vpn_type == "netns":
            flags.extend(["--network", f"ns:/run/netns/{config.network.vpn_netns}"])
        else:
            flags.extend(["--network", config.network.network_name])
            flags.extend(["--device", "/dev/net/tun"])
    return flags


def _derive_cap_flags(config: VMConfig) -> list[str]:
    flags: list[str] = []
    for cap in config.security.cap_drop:
        flags.extend(["--cap-drop", cap])
    if not config.security.cap_add:
        if config.network.mode == "bridge" and config.network.policy in (
            "internet",
            "proxy",
        ):
            flags.extend(["--cap-add", "NET_ADMIN"])
        if config.network.mode == "openvpn" and config.network.vpn_type == "container":
            flags.extend(["--cap-add", "NET_ADMIN"])
    else:
        for cap in config.security.cap_add:
            flags.extend(["--cap-add", cap])
    return flags


def _pre_copy_files(config: VMConfig, uuid_str: str) -> None:
    if not config.files:
        return
    args = _podman_argv(
        "volume", "inspect", "-f", "{{.Mountpoint}}", f"{uuid_str}-workspace"
    )
    try:
        result = subprocess.run(
            args, capture_output=True, text=True, timeout=30, check=True
        )
    except subprocess.CalledProcessError as exc:
        # Requested files are part of the VM contract: fail the create.
        print(
            f"vm: cannot inspect workspace volume mountpoint: {exc.stderr}",
            file=sys.stderr,
        )
        raise
    mountpoint = result.stdout.strip()
    for entry in config.files:
        src = Path(os.path.expanduser(entry.src))
        dst = Path(mountpoint) / entry.dst.lstrip("/")
        if src.is_dir():
            shutil.copytree(src, dst, dirs_exist_ok=True)
        elif src.is_file():
            dst.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(src, dst)
        else:
            msg = f"vm: files entry source not found: {src}"
            raise FileNotFoundError(msg)


def _build_run_args(
    config: VMConfig, uuid_str: str, ssh_files: list[SSHFile]
) -> list[str]:
    run_args: list[str] = [
        str(_podman_binary()),
        "run",
        "-d",
        "--systemd=always",
        "--name",
        uuid_str,
        "--label",
        f"{VM_LABEL_PREFIX}.type=vm",
        "--label",
        f"{VM_LABEL_PREFIX}.uuid={uuid_str}",
        "--label",
        f"{VM_LABEL_PREFIX}.config={_config_sha256(config)}",
        "-v",
        f"{uuid_str}-workspace:/workspace",
        "-v",
        f"{uuid_str}-transcripts:/transcripts",
        "-v",
        f"{uuid_str}-cache:/cache",
        "--userns=keep-id",
        "--memory",
        config.resources.memory,
        "--cpus",
        str(config.resources.cpus),
        "--pids-limit",
        str(config.resources.pids_limit),
        "--health-on-failure=stop",
        *(_derive_network_flags(config)),
        *(_derive_cap_flags(config)),
    ]
    if config.security.no_new_privileges:
        run_args.extend(["--security-opt", "no-new-privileges"])
    if config.security.read_only_rootfs:
        run_args.extend(
            [
                "--read-only",
                "--tmpfs",
                "/tmp:rw,noexec,nosuid",
                "--tmpfs",
                "/run:rw,noexec,nosuid",
            ]
        )
    for env_key, env_val in config.env.items():
        run_args.extend(["-e", f"{env_key}={env_val}"])
    for mount_entry in config.mounts:
        run_args.extend(["--mount", f"type=bind,src={mount_entry},ro"])
    run_args.extend(runtime_secret_args(uuid_str, ssh_files))
    run_args.append(f"{VM_IMAGE_PREFIX}:{uuid_str}")
    return run_args


def _ensure_bridge_network(cfg: VMConfig) -> None:
    if cfg.network.mode != "bridge":
        return
    try:
        subprocess.run(
            _podman_argv("network", "exists", cfg.network.network_name),
            capture_output=True,
            check=True,
            timeout=30,
        )
    except subprocess.CalledProcessError as exc:
        print(
            f"vm: network {cfg.network.network_name} missing: {exc.stderr}; creating",
            file=sys.stderr,
        )
        subprocess.run(
            _podman_argv("network", "create", cfg.network.network_name),
            check=True,
            timeout=30,
        )
        print(f"vm: network {cfg.network.network_name} created", file=sys.stderr)


def _ensure_volume(vol_name: str) -> None:
    try:
        subprocess.run(
            _podman_argv("volume", "inspect", vol_name),
            capture_output=True,
            check=True,
            timeout=30,
        )
    except subprocess.CalledProcessError as exc:
        print(f"vm: volume {vol_name} missing: {exc.stderr}; creating", file=sys.stderr)
        subprocess.run(
            _podman_argv("volume", "create", vol_name),
            check=True,
            timeout=30,
        )


def _build_context(
    cfg: VMConfig,
    password: str,
    vm_dir: Path,
    inputs: _BuildContextInputs,
) -> Mapping[str, object]:
    net_enabled = cfg.network.mode != "none"
    vpn_assets = inputs.staged_vpn_assets
    spec = build_provision_spec(cfg.components)
    require_host_repos(spec, find_workspace_root())
    return {
        "workspace_stage_commands": staging_commands(
            spec, _BUILD_SRC_MOUNT, VM_INSTALL_ROOT, sudo=False
        ),
        "install_ci_command": install_ci_command(
            _GUEST_INSTALL_DEFAULTS, _GUEST_AUX_DEFAULTS, VM_INSTALL_ROOT
        ),
        "guest_boot_node_commands": " && ".join(
            guest_boot_node_commands(VM_INSTALL_ROOT)
        ),
        "guest_install_defaults": _GUEST_INSTALL_DEFAULTS,
        "guest_aux_defaults": _GUEST_AUX_DEFAULTS,
        # COPY sources below are relative to the build context (vm_dir), so
        # any WS_VM_DIR works, including one outside the workspace root.
        "vm_install_aux_defaults": inputs.install_files.aux_defaults.name,
        "security": cfg.security,
        "credentials": cfg.credentials,
        "ssh": cfg.ssh,
        "network": cfg.network,
        "traefik_enabled": net_enabled and cfg.web_ui,
        "network_enabled": net_enabled and cfg.network.policy in ("internet", "proxy"),
        "openvpn_enabled": (
            cfg.network.mode == "openvpn" and cfg.network.vpn_type == "container"
        ),
        "password": password,
        "certs": "certs/",
        "vm_install_defaults": inputs.install_files.install_defaults.name,
        "container_uid": _get_uid(),
        "build_ssh_agent": agent_forwarding_available(),
        "build_ssh_key_ids": build_key_ids(inputs.ssh_files),
        "vm_opencode_json": "vm-opencode.json",
        "vm_opencode_service": "vm-opencode.service",
        "vm_traefik_service": "vm-traefik.service",
        "vm_traefik_static": "vm-traefik-static.yml",
        "vm_traefik_dynamic": "vm-traefik-dynamic.yml",
        "vm_workspace_network_service": "vm-workspace-network.service",
        "vm_network_setup": _NETWORK_SETUP_NAME,
        "vm_opencode_home": _OPENCODE_HOME_NAME,
        "vm_openvpn_service": "vm-openvpn.service",
        "vpn_config": vpn_assets.get("vpn_config", ""),
        "vpn_auth": vpn_assets.get("vpn_auth", ""),
        "container_user": VM_CONTAINER_USER,
        "container_home": VM_CONTAINER_HOME,
        "container_install_root": VM_INSTALL_ROOT,
        "policy": cfg.network.policy,
        "proxy_url": cfg.network.proxy_url,
    }


_NETWORK_SETUP_NAME = "workspace-network-setup"
_NETWORK_SETUP_SRC = Path("res/systemd/workspace-network-setup")
# credentials.mode=clone: the host ~/.config/opencode, staged for COPY.
_OPENCODE_HOME_NAME = "opencode-home"
_BUILD_CI_MOUNT = "/mnt/workspace-ci"
_BUILD_SRC_MOUNT = "/mnt/workspace-src"
_GUEST_INSTALL_DEFAULTS = "/tmp/install-defaults.yaml"
_GUEST_AUX_DEFAULTS = "/tmp/install-aux-defaults.yaml"


class _CloneCredentialsMissingError(RuntimeError):
    """credentials.mode clone needs the host OpenCode config directory."""

    def __init__(self, path: Path) -> None:
        super().__init__(f"credentials.mode clone: {path} does not exist")


class _CIRootMissingError(RuntimeError):
    """The sealed /opt/workspace-ci toolchain is not deployed on the host."""

    def __init__(self, root: Path) -> None:
        super().__init__(f"sealed CI toolchain missing at {root} - run: sudo make init")


def _render_and_build(
    uuid_str: str,
    vm_dir: Path,
    context: Mapping[str, object],
    ssh_files: list[SSHFile],
) -> None:
    # Secrets never reach the build command line or a layer: the password
    # only via the rendered opencode unit, SSH keys only as --secret mounts.
    if not (_DEPLOYED_CI_ROOT / "scripts" / "install-system-deps").is_file():
        raise _CIRootMissingError(_DEPLOYED_CI_ROOT)
    (vm_dir / "Dockerfile").write_text(_render_template("Dockerfile.vm.j2", context))
    _generate_dockerignore(vm_dir)
    # The staging RUN reads mutable host volumes (/mnt/workspace-src,
    # /mnt/workspace-ci); buildah caches RUN layers by command string, not
    # volume content, so a cached layer would serve stale checkout code.
    # Always build fresh.
    build_args = ["build", "--format", "docker", "--no-cache"]
    if context["build_ssh_agent"]:
        build_args.extend(["--ssh", "default"])
    build_args.extend(build_secret_args(ssh_files))
    build_args.extend(
        [
            "-t",
            f"{VM_IMAGE_PREFIX}:{uuid_str}",
            # Build-time RO volume, not --build-context: buildah checksums a
            # named context in full and the sealed tree has root-only files.
            "--volume",
            f"{_DEPLOYED_CI_ROOT}:{_BUILD_CI_MOUNT}:ro",
            # Host checkout: checkout paths + repos rsynced per the provision spec.
            "--volume",
            f"{find_workspace_root()}:{_BUILD_SRC_MOUNT}:ro",
            "-f",
            str(vm_dir / "Dockerfile"),
            # Context = the VM dir: every COPY source is a file staged there.
            str(vm_dir),
        ]
    )
    try:
        _podman(*build_args, timeout=_PODMAN_BUILD_TIMEOUT)
    finally:
        # Cloned credentials live in the image only, never in the VM dir.
        staged_home = vm_dir / _OPENCODE_HOME_NAME
        if staged_home.exists():
            shutil.rmtree(staged_home)


def _inspect(uuid_str: str, fmt: str) -> str:
    out = subprocess.run(
        _podman_argv("inspect", "-f", fmt, uuid_str),
        capture_output=True,
        text=True,
        check=True,
    )
    if out.stderr:
        sys.stderr.write(out.stderr)
    return out.stdout.strip()


def _post_run_inspect(uuid_str: str, vm_dir: Path, cfg: VMConfig) -> None:
    try:
        pid = _inspect(uuid_str, "{{.State.Pid}}")
        (vm_dir / "pid").write_text(pid)
        if cfg.network.mode == "bridge":
            net = cfg.network.network_name
            container_ip = _inspect(
                uuid_str, f"{{{{.NetworkSettings.Networks.{net}.IPAddress}}}}"
            )
            if not container_ip:
                print(f"vm: WARNING: no bridge IP for {uuid_str}", file=sys.stderr)
            else:
                with open("/etc/hosts", "a") as f:
                    f.write(f"{container_ip} {uuid_str}.vm.local\n")
    except subprocess.CalledProcessError as exc:
        raise _VMExecError(exc.stderr) from exc


def _generate_companion_files(
    vm_dir: Path, cfg: VMConfig, context: Mapping[str, object]
) -> None:
    if cfg.provider:
        opencode_cfg = {
            "provider": {
                cfg.provider.name: {
                    "npm": "@ai-sdk/openai-compatible",
                    "options": cfg.provider.options,
                }
            },
            "server": {"port": 4096, "hostname": "127.0.0.1"},
        }
    else:
        opencode_cfg = {"server": {"port": 4096, "hostname": "127.0.0.1"}}
    (vm_dir / "vm-opencode.json").write_text(json.dumps(opencode_cfg))
    svc = _render_template("systemd-opencode.service.j2", context)
    (vm_dir / "vm-opencode.service").write_text(svc)
    if context.get("traefik_enabled"):
        (vm_dir / "vm-traefik.service").write_text(
            _render_template("systemd-traefik.service.j2", context)
        )
        (vm_dir / "vm-traefik-static.yml").write_text(
            _render_template("traefik-static.yml.j2", context)
        )
        (vm_dir / "vm-traefik-dynamic.yml").write_text(
            _render_template("traefik-dynamic.yml.j2", context)
        )
    if context.get("network_enabled"):
        (vm_dir / "vm-workspace-network.service").write_text(
            _render_template("systemd-workspace-network.service.j2", context)
        )
        shutil.copy2(
            find_workspace_root() / _NETWORK_SETUP_SRC, vm_dir / _NETWORK_SETUP_NAME
        )
    if cfg.credentials.mode == "clone":
        src = Path.home() / ".config" / "opencode"
        if not src.is_dir():
            raise _CloneCredentialsMissingError(src)
        shutil.copytree(src, vm_dir / _OPENCODE_HOME_NAME, dirs_exist_ok=True)
    if context.get("openvpn_enabled"):
        (vm_dir / "vm-openvpn.service").write_text(
            _render_template("systemd-openvpn.service.j2", context)
        )
