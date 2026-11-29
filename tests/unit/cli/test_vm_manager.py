"""Unit tests for vm build/core helper functions (no podman required)."""

from __future__ import annotations

import os
import subprocess
import sys
from pathlib import Path

import pytest

from workspace.cli.vm_build import (
    _build_run_args,
    _derive_cap_flags,
    _derive_network_flags,
    _get_uid,
)
from workspace.cli.vm_core import (
    PodmanNotDeployedError,
    _config_sha256,
    _generate_dockerignore,
    _generate_password,
    _podman,
    _podman_binary,
    _remove_hosts_entry,
    _render_template,
)
from workspace.cli.vm_ssh_keys import SSHFile
from workspace.types.vm import VM_CONTAINER_HOME, VMConfig

_PASSWORD_LEN = 32
_UNIQUENESS_COUNT = 100
_SHA256_HEX_LEN = 16


class TestGeneratePassword:
    def test_length(self) -> None:
        pw = _generate_password(_PASSWORD_LEN)
        assert len(pw) == _PASSWORD_LEN

    def test_alphanumeric(self) -> None:
        pw = _generate_password(64)
        assert pw.isalnum()

    def test_uniqueness(self) -> None:
        passwords = {
            _generate_password(_PASSWORD_LEN) for _ in range(_UNIQUENESS_COUNT)
        }
        assert len(passwords) == _UNIQUENESS_COUNT


class TestConfigSha256:
    def test_stable(self) -> None:
        cfg = VMConfig.model_validate({"components": ["opencode"]})
        digest = _config_sha256(cfg)
        assert len(digest) == _SHA256_HEX_LEN
        assert digest == _config_sha256(cfg)

    def test_different_configs(self) -> None:
        a = VMConfig.model_validate({"components": ["opencode"]})
        b = VMConfig.model_validate({"components": ["opencode", "traefik"]})
        assert _config_sha256(a) != _config_sha256(b)


class TestRenderTemplate:
    def test_renders_opencode_service(self) -> None:
        result = _render_template(
            "systemd-opencode.service.j2",
            {"password": "pw", "traefik_enabled": False, "network_enabled": False},
        )
        assert "OPENCODE_SERVER_PASSWORD=pw" in result


class TestDeriveNetworkFlags:
    def test_none_mode(self) -> None:
        cfg = VMConfig.model_validate({"components": ["opencode"]})
        flags = _derive_network_flags(cfg)
        assert flags == ["--network", "none"]

    def test_bridge_mode(self) -> None:
        cfg = VMConfig.model_validate(
            {"components": ["opencode"], "network": {"mode": "bridge"}}
        )
        flags = _derive_network_flags(cfg)
        assert "--network" in flags
        assert "workspace-vm-net" in flags

    def test_host_mode(self) -> None:
        cfg = VMConfig.model_validate(
            {"components": ["opencode"], "network": {"mode": "host"}}
        )
        flags = _derive_network_flags(cfg)
        assert flags == ["--network", "host"]

    def test_openvpn_netns(self, monkeypatch) -> None:
        monkeypatch.setattr(sys, "platform", "linux")
        cfg = VMConfig.model_validate(
            {
                "components": ["opencode"],
                "network": {
                    "mode": "openvpn",
                    "vpn_type": "netns",
                    "vpn_netns": "myvpn",
                    "vpn_config": "/tmp/client.ovpn",
                },
            }
        )
        flags = _derive_network_flags(cfg)
        assert "--network" in flags
        assert "ns:/run/netns/myvpn" in flags


class TestDeriveCapFlags:
    def test_default_no_caps(self) -> None:
        cfg = VMConfig.model_validate({"components": ["opencode"]})
        flags = _derive_cap_flags(cfg)
        assert "--cap-drop" in flags
        assert "ALL" in flags
        assert "--cap-add" not in flags

    def test_internet_policy_adds_net_admin(self) -> None:
        cfg = VMConfig.model_validate(
            {
                "components": ["opencode"],
                "network": {"mode": "bridge", "policy": "internet"},
            }
        )
        flags = _derive_cap_flags(cfg)
        assert "--cap-add" in flags
        assert "NET_ADMIN" in flags

    def test_user_override(self) -> None:
        cfg = VMConfig.model_validate(
            {
                "components": ["opencode"],
                "security": {"cap_add": ["SYS_PTRACE"]},
            }
        )
        flags = _derive_cap_flags(cfg)
        assert "SYS_PTRACE" in flags
        assert "NET_ADMIN" not in flags

    def test_openvpn_container_adds_net_admin(self) -> None:
        cfg = VMConfig.model_validate(
            {
                "components": ["opencode"],
                "network": {
                    "mode": "openvpn",
                    "vpn_type": "container",
                    "vpn_config": "/tmp/test.ovpn",
                },
            }
        )
        flags = _derive_cap_flags(cfg)
        assert "NET_ADMIN" in flags

    def test_unrestricted_no_extra_caps(self) -> None:
        cfg = VMConfig.model_validate(
            {
                "components": ["opencode"],
                "network": {"mode": "bridge", "policy": "unrestricted"},
            }
        )
        flags = _derive_cap_flags(cfg)
        assert "NET_ADMIN" not in flags
        assert "--cap-add" not in flags


class TestCLIDispatch:
    def test_help_flag(self) -> None:
        result = subprocess.run(
            ["bash", "workspace/scripts/bin/vm", "--help"],
            capture_output=True,
            text=True,
            timeout=10,
            check=False,
        )
        assert result.returncode == 0
        assert "usage:" in result.stdout

    def test_dash_h_flag(self) -> None:
        result = subprocess.run(
            ["bash", "workspace/scripts/bin/vm", "-h"],
            capture_output=True,
            text=True,
            timeout=10,
            check=False,
        )
        assert result.returncode == 0
        assert "usage:" in result.stdout

    def test_no_args_shows_usage(self) -> None:
        result = subprocess.run(
            ["bash", "workspace/scripts/bin/vm"],
            capture_output=True,
            text=True,
            timeout=10,
            check=False,
        )
        assert result.returncode == 0
        assert "usage:" in result.stdout

    def test_unknown_subcommand(self) -> None:
        result = subprocess.run(
            ["bash", "workspace/scripts/bin/vm", "nonexistent"],
            capture_output=True,
            text=True,
            timeout=10,
            check=False,
        )
        assert result.returncode == 1
        assert "unknown subcommand" in result.stderr


def _podman_available() -> bool:
    try:
        _podman_binary()
    except PodmanNotDeployedError:
        return False
    return True


class TestPodman:
    @pytest.mark.skipif(
        not _podman_available(),
        reason="deployed podman runtime missing",
    )
    def test_podman_wrapper(self) -> None:
        result = _podman("version")
        assert result.returncode == 0
        assert "Version:" in result.stdout


class TestGetUid:
    def test_returns_digit_string(self) -> None:
        uid = _get_uid()
        assert uid.isdigit()
        assert len(uid) > 0


class TestGenerateDockerignore:
    def test_writes_dockerignore(self, tmp_path: Path) -> None:
        vm_dir = tmp_path / "test-vm"
        vm_dir.mkdir()
        _generate_dockerignore(vm_dir)
        di = vm_dir / ".dockerignore"
        assert di.exists()
        content = di.read_text()
        lines = content.splitlines()
        assert {"password", "pid", "vm.yaml"} <= set(lines)
        # The build context is the VM dir; Traefik certs are COPYed from it.
        assert "certs/" not in lines


class TestBuildRunArgs:
    @pytest.fixture(autouse=True)
    def _deployed_podman(self, monkeypatch) -> None:
        monkeypatch.setattr(
            "workspace.cli.vm_build._podman_binary", lambda: Path("/ci/bin/podman")
        )

    def test_minimal_config_args(self) -> None:
        cfg = VMConfig.model_validate({"components": ["opencode"]})
        args = _build_run_args(cfg, "test-uuid", [])
        assert args[0] == "/ci/bin/podman"
        assert "run" in args
        assert "-d" in args
        assert "test-uuid" in args
        assert "workspace.type=vm" in args
        assert "workspace.uuid=test-uuid" in args
        assert "workspace.config=" in " ".join(args)
        assert "--network" in args
        assert "none" in args
        assert "--userns=keep-id" in args
        assert "--memory" in args
        assert "4g" in args
        assert "--cpus" in args
        assert "--pids-limit" in args
        assert "--health-on-failure=stop" in args

    def test_ssh_files_mount_as_runtime_secrets(self, tmp_path: Path) -> None:
        cfg = VMConfig.model_validate({"components": ["opencode"]})
        files = [SSHFile(tmp_path / "id_ed25519", "id_ed25519", True)]
        args = _build_run_args(cfg, "test-uuid", files)
        idx = args.index("--secret")
        uid, gid = os.getuid(), os.getgid()
        assert args[idx + 1] == (
            "test-uuid-ssh-0,type=mount,"
            f"target={VM_CONTAINER_HOME}/.ssh/id_ed25519,"
            f"uid={uid},gid={gid},mode=0600"
        )
        assert args[-1] == "workspace-vm:test-uuid"

    def test_read_only_args(self) -> None:
        cfg = VMConfig.model_validate({"components": ["opencode"]})
        args = _build_run_args(cfg, "test-uuid", [])
        assert "--read-only" in args
        assert "--tmpfs" in args
        assert "/tmp:rw,noexec,nosuid" in args
        assert "/run:rw,noexec,nosuid" in args

    def test_no_new_privileges(self) -> None:
        cfg = VMConfig.model_validate({"components": ["opencode"]})
        args = _build_run_args(cfg, "test-uuid", [])
        assert "--security-opt" in args
        assert "no-new-privileges" in args

    def test_env_vars_injected(self) -> None:
        cfg = VMConfig.model_validate(
            {"components": ["opencode"], "env": {"KEY": "val"}}
        )
        args = _build_run_args(cfg, "test-uuid", [])
        assert "-e" in args
        assert "KEY=val" in args

    def test_bridge_network_mode(self) -> None:
        cfg = VMConfig.model_validate(
            {"components": ["opencode"], "network": {"mode": "bridge"}}
        )
        args = _build_run_args(cfg, "test-uuid", [])
        assert "--network" in args
        assert "workspace-vm-net" in args

    def test_permissive_security_skips_flags(self) -> None:
        cfg = VMConfig.model_validate(
            {
                "components": ["opencode"],
                "security": {"no_new_privileges": False, "read_only_rootfs": False},
            }
        )
        args = _build_run_args(cfg, "test-uuid", [])
        assert "no-new-privileges" not in args
        assert "--read-only" not in args


class TestRemoveHostsEntry:
    def test_no_file_no_error(self, tmp_path: Path) -> None:
        _remove_hosts_entry("nonexistent-uuid-12345")
