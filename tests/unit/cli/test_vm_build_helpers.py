"""Unit tests for vm_build and vm_core helpers added for macOS support."""

from __future__ import annotations

import subprocess
import sys
from pathlib import Path
from unittest.mock import MagicMock

import pytest

from workspace.cli.vm_build import (
    _build_context,
    _build_context_inputs,
    _derive_network_flags,
    _generate_companion_files,
    _render_and_build,
    _stage_vpn_assets,
)
from workspace.cli.vm_core import (
    _PODMAN_BUILD_TIMEOUT,
    _config_sha256,
    _ensure_podman_machine,
    _podman,
    _PodmanMachineError,
    _remove_hosts_entry,
)
from workspace.cli.vm_provision_spec import InstallFiles, MissingHostRepoError
from workspace.cli.vm_ssh_keys import SSHFile
from workspace.types.vm import (
    VM_CONTAINER_HOME,
    VM_CONTAINER_USER,
    VM_INSTALL_ROOT,
    VMConfig,
)

_SHA256_HEX_LEN = 16
_MANDATORY_DIRS = ("WORKSPACE-CI", "WORKSPACE-DATAOPS", "WORKSPACE-GUARD")


def _files(tmp_path: Path) -> InstallFiles:
    return InstallFiles(
        install_defaults=tmp_path / "defaults.yaml",
        aux_defaults=tmp_path / "aux.yaml",
    )


@pytest.fixture
def host_root(vm_host_root: Path) -> Path:
    return vm_host_root


@pytest.mark.usefixtures("host_root")
class TestBuildContext:
    def test_includes_workspace_constants(self, tmp_path: Path) -> None:
        cfg = VMConfig.model_validate(
            {
                "components": ["opencode", "traefik"],
                "network": {
                    "mode": "bridge",
                    "policy": "proxy",
                    "proxy_url": "http://proxy:3128",
                },
            }
        )
        vm_dir = tmp_path / "vm"
        vm_dir.mkdir()
        ctx = _build_context(
            cfg,
            "pw",
            vm_dir,
            _build_context_inputs(_files(tmp_path), []),
        )

        assert ctx["container_user"] == VM_CONTAINER_USER
        assert ctx["container_home"] == VM_CONTAINER_HOME
        assert ctx["container_install_root"] == VM_INSTALL_ROOT
        assert ctx["traefik_enabled"] is True
        assert ctx["network_enabled"] is True
        assert ctx["policy"] == "proxy"

    def test_stages_spec_repos_and_aux_defaults(self, tmp_path: Path) -> None:
        cfg = VMConfig.model_validate({"components": ["opencode"]})
        vm_dir = tmp_path / "vm"
        vm_dir.mkdir()
        ctx = _build_context(
            cfg, "pw", vm_dir, _build_context_inputs(_files(tmp_path), [])
        )
        stage = "\n".join(ctx["workspace_stage_commands"])
        for name in _MANDATORY_DIRS:
            assert (
                f"/mnt/workspace-src/projects/{name}/ /opt/workspace/projects/{name}/"
                in stage
            )
        assert "/mnt/workspace-src/res/ /opt/workspace/res/" in stage
        assert "WORKSPACE-BROWSER" not in stage
        assert ctx["install_ci_command"] == (
            "make install-ci INSTALL_DEFAULTS=/tmp/install-defaults.yaml "
            "AUX_DEFAULTS=/tmp/install-aux-defaults.yaml WORKSPACE_REPOS_STAGED=1 "
            "CI_WORKSPACE_ROOT=/opt/workspace "
            "PLAYWRIGHT_BROWSERS_PATH=/opt/workspace/.boot-linux/playwright-browsers"
        )
        # COPY sources are relative to the build context (the VM dir).
        assert ctx["vm_install_aux_defaults"] == "aux.yaml"
        assert ctx["vm_install_defaults"] == "defaults.yaml"
        for key in ("certs", "vm_opencode_json", "vm_opencode_service"):
            assert not str(ctx[key]).startswith("/"), key

    def test_missing_host_repo_fails_before_render(
        self, tmp_path: Path, host_root: Path
    ) -> None:
        cfg = VMConfig.model_validate({"components": ["opencode", "browser"]})
        vm_dir = tmp_path / "vm"
        vm_dir.mkdir()
        with pytest.raises(MissingHostRepoError, match="workspace-browser"):
            _build_context(
                cfg, "pw", vm_dir, _build_context_inputs(_files(tmp_path), [])
            )
        assert not (vm_dir / "Dockerfile").exists()
        assert host_root.is_dir()


class TestStageVpnAssets:
    def test_stages_config_and_auth(self, tmp_path: Path, monkeypatch) -> None:
        monkeypatch.chdir(tmp_path)
        ovpn = tmp_path / "vpn" / "client.ovpn"
        ovpn.parent.mkdir(parents=True)
        ovpn.write_text("remote vpn.example.com\nproto udp\ndev tun\n")
        auth = tmp_path / "vpn" / "auth.txt"
        auth.write_text("user\npass\n")

        cfg = VMConfig.model_validate(
            {
                "components": ["opencode"],
                "network": {
                    "mode": "openvpn",
                    "vpn_type": "container",
                    "vpn_config": str(ovpn),
                    "vpn_auth": str(auth),
                },
            }
        )
        vm_dir = tmp_path / "vm"
        vm_dir.mkdir()
        staged = _stage_vpn_assets(vm_dir, cfg)

        assert (vm_dir / "client.ovpn").exists()
        assert (vm_dir / "auth.txt").exists()
        assert staged == {"vpn_config": "client.ovpn", "vpn_auth": "auth.txt"}

    def test_returns_empty_when_not_openvpn_container(self, tmp_path: Path) -> None:
        cfg = VMConfig.model_validate({"components": ["opencode"]})
        vm_dir = tmp_path / "vm"
        vm_dir.mkdir()
        assert _stage_vpn_assets(vm_dir, cfg) == {"vpn_config": "", "vpn_auth": ""}


@pytest.mark.usefixtures("host_root")
class TestGenerateCompanionFiles:
    def test_writes_openvpn_service(self, tmp_path: Path) -> None:
        cfg = VMConfig.model_validate(
            {
                "components": ["opencode", "openvpn"],
                "network": {
                    "mode": "openvpn",
                    "vpn_type": "container",
                    "vpn_config": "/tmp/test.ovpn",
                },
            }
        )
        vm_dir = tmp_path / "vm"
        vm_dir.mkdir()
        ctx = _build_context(
            cfg,
            "pw",
            vm_dir,
            _build_context_inputs(
                _files(tmp_path),
                [],
                {"vpn_config": "client.ovpn", "vpn_auth": ""},
            ),
        )

        _generate_companion_files(vm_dir, cfg, ctx)

        assert (vm_dir / "vm-openvpn.service").exists()

    def test_writes_traefik_and_network_services(
        self, tmp_path: Path, host_root: Path
    ) -> None:
        setup = host_root / "res" / "systemd" / "workspace-network-setup"
        setup.parent.mkdir(parents=True, exist_ok=True)
        setup.write_text("#!/bin/sh\n")
        cfg = VMConfig.model_validate(
            {
                "components": ["opencode", "traefik"],
                "network": {"mode": "bridge", "policy": "internet"},
            }
        )
        vm_dir = tmp_path / "vm"
        vm_dir.mkdir()
        ctx = _build_context(
            cfg,
            "pw",
            vm_dir,
            _build_context_inputs(_files(tmp_path), []),
        )

        _generate_companion_files(vm_dir, cfg, ctx)

        assert (vm_dir / "vm-opencode.json").exists()
        assert (vm_dir / "vm-traefik.service").exists()
        assert (vm_dir / "vm-workspace-network.service").exists()
        # Staged into the build context; the Dockerfile COPYs it by name.
        assert (vm_dir / ctx["vm_network_setup"]).read_text() == "#!/bin/sh\n"

    def test_clone_credentials_staged_from_home(
        self, tmp_path: Path, monkeypatch
    ) -> None:
        home = tmp_path / "home"
        (home / ".config" / "opencode").mkdir(parents=True)
        (home / ".config" / "opencode" / "auth.json").write_text("{}")
        monkeypatch.setattr(Path, "home", lambda: home)
        cfg = VMConfig.model_validate(
            {"components": ["opencode"], "credentials": {"mode": "clone"}}
        )
        vm_dir = tmp_path / "vm"
        vm_dir.mkdir()
        ctx = _build_context(
            cfg, "pw", vm_dir, _build_context_inputs(_files(tmp_path), [])
        )

        _generate_companion_files(vm_dir, cfg, ctx)

        assert (vm_dir / ctx["vm_opencode_home"] / "auth.json").read_text() == "{}"

    def test_clone_credentials_missing_fails(self, tmp_path: Path, monkeypatch) -> None:
        monkeypatch.setattr(Path, "home", lambda: tmp_path / "nohome")
        cfg = VMConfig.model_validate(
            {"components": ["opencode"], "credentials": {"mode": "clone"}}
        )
        vm_dir = tmp_path / "vm"
        vm_dir.mkdir()
        ctx = _build_context(
            cfg, "pw", vm_dir, _build_context_inputs(_files(tmp_path), [])
        )
        with pytest.raises(RuntimeError, match=r"credentials\.mode clone"):
            _generate_companion_files(vm_dir, cfg, ctx)


@pytest.mark.usefixtures("host_root")
class TestRenderAndBuild:
    @pytest.mark.parametrize("agent", [True, False])
    def test_ssh_agent_and_key_secrets(
        self, tmp_path: Path, monkeypatch, agent: bool
    ) -> None:
        vm_dir = tmp_path / "vm"
        vm_dir.mkdir()
        key = tmp_path / "id_test"
        key.write_text("-----BEGIN OPENSSH PRIVATE KEY-----\nx\n")
        pub = tmp_path / "id_test.pub"
        pub.write_text("ssh-ed25519 AAAA x\n")
        files = [SSHFile(key, "id_test", True), SSHFile(pub, "id_test.pub", False)]
        calls: list[tuple[str, ...]] = []

        def _fake_podman(*args: str, **_kwargs: int) -> MagicMock:
            calls.append(args)
            return MagicMock(returncode=0, stdout="", stderr="")

        monkeypatch.setattr("workspace.cli.vm_build._podman", _fake_podman)
        monkeypatch.setattr("workspace.cli.vm_build._get_uid", lambda: "1000")
        monkeypatch.setattr(
            "workspace.cli.vm_build.agent_forwarding_available", lambda: agent
        )
        ci_root = tmp_path / "ci"
        (ci_root / "scripts").mkdir(parents=True)
        (ci_root / "scripts" / "install-system-deps").write_text("#!/bin/bash\n")
        monkeypatch.setattr("workspace.cli.vm_build._DEPLOYED_CI_ROOT", ci_root)

        cfg = VMConfig.model_validate({"components": ["opencode"]})
        ctx = _build_context(
            cfg,
            "pw",
            vm_dir,
            _build_context_inputs(_files(tmp_path), files),
        )
        _render_and_build("uuid", vm_dir, ctx, files)

        build_args = calls[0]
        assert ("--ssh" in build_args) is agent
        idx = build_args.index("--secret")
        assert build_args[idx + 1] == f"id=ssh-key-0,src={key}"
        assert build_args.count("--secret") == 1
        assert "workspace-vm:uuid" in build_args
        dockerfile = (vm_dir / "Dockerfile").read_text()
        assert ("--mount=type=ssh,uid=1000" in dockerfile) is agent
        assert "--mount=type=secret,id=ssh-key-0,uid=1000,mode=0400" in dockerfile
        assert 'GIT_SSH_COMMAND="ssh -i /run/secrets/ssh-key-0"' in dockerfile
        assert str(key) not in dockerfile

    def test_build_passes_ci_context_and_no_password(
        self, tmp_path: Path, monkeypatch, host_root: Path
    ) -> None:
        vm_dir = tmp_path / "vm"
        vm_dir.mkdir()
        ci_root = tmp_path / "ci"
        (ci_root / "scripts").mkdir(parents=True)
        (ci_root / "scripts" / "install-system-deps").write_text("#!/bin/bash\n")
        calls: list[tuple[str, ...]] = []
        timeouts: list[int] = []

        def _fake_podman(*args: str, timeout: int) -> MagicMock:
            calls.append(args)
            timeouts.append(timeout)
            return MagicMock(returncode=0, stdout="", stderr="")

        monkeypatch.setattr("workspace.cli.vm_build._DEPLOYED_CI_ROOT", ci_root)
        monkeypatch.setattr("workspace.cli.vm_build._podman", _fake_podman)
        monkeypatch.setattr("workspace.cli.vm_build._get_uid", lambda: "1000")
        cfg = VMConfig.model_validate({"components": ["opencode"]})
        ctx = _build_context(
            cfg,
            "s3cret-pw",
            vm_dir,
            _build_context_inputs(_files(tmp_path), []),
        )
        _render_and_build("uuid", vm_dir, ctx, [])

        build_args = calls[0]
        assert "--secret" not in build_args
        assert "--build-arg" not in build_args
        volumes = [
            build_args[i + 1] for i, a in enumerate(build_args) if a == "--volume"
        ]
        assert volumes == [
            f"{ci_root}:/mnt/workspace-ci:ro",
            f"{host_root}:/mnt/workspace-src:ro",
        ]
        dockerfile = (vm_dir / "Dockerfile").read_text()
        assert "RUN test -f /mnt/workspace-src/Makefile && \\" in dockerfile
        assert "COPY workspace/" not in dockerfile
        assert "AUX_DEFAULTS=/tmp/install-aux-defaults.yaml" in dockerfile
        assert not any("s3cret-pw" in a for a in build_args)
        assert not any("OPENCODE_SERVER_PASSWORD" in a for a in build_args)
        assert timeouts == [_PODMAN_BUILD_TIMEOUT]
        # The VM dir is the build context; COPY sources are relative to it.
        assert build_args[-1] == str(vm_dir)
        copies = [ln for ln in dockerfile.splitlines() if ln.startswith("COPY ")]
        assert copies
        for line in copies:
            assert not line.split()[-2].startswith("/"), line

    def test_staged_clone_credentials_removed_even_if_build_fails(
        self, tmp_path: Path, monkeypatch
    ) -> None:
        vm_dir = tmp_path / "vm"
        (vm_dir / "opencode-home").mkdir(parents=True)
        (vm_dir / "opencode-home" / "auth.json").write_text("{}")
        ci_root = tmp_path / "ci"
        (ci_root / "scripts").mkdir(parents=True)
        (ci_root / "scripts" / "install-system-deps").write_text("#!/bin/bash\n")

        def _failing_podman(*args: str, timeout: int) -> MagicMock:
            raise subprocess.CalledProcessError(125, list(args))

        monkeypatch.setattr("workspace.cli.vm_build._DEPLOYED_CI_ROOT", ci_root)
        monkeypatch.setattr("workspace.cli.vm_build._podman", _failing_podman)
        monkeypatch.setattr("workspace.cli.vm_build._get_uid", lambda: "1000")
        cfg = VMConfig.model_validate({"components": ["opencode"]})
        ctx = _build_context(
            cfg, "pw", vm_dir, _build_context_inputs(_files(tmp_path), [])
        )
        with pytest.raises(subprocess.CalledProcessError):
            _render_and_build("uuid", vm_dir, ctx, [])
        assert not (vm_dir / "opencode-home").exists()

    def test_build_fails_fast_without_ci_root(
        self, tmp_path: Path, monkeypatch
    ) -> None:
        vm_dir = tmp_path / "vm"
        vm_dir.mkdir()
        calls: list[tuple[str, ...]] = []
        monkeypatch.setattr(
            "workspace.cli.vm_build._DEPLOYED_CI_ROOT", tmp_path / "missing"
        )
        monkeypatch.setattr(
            "workspace.cli.vm_build._podman", lambda *a: calls.append(a)
        )
        with pytest.raises(RuntimeError, match="sealed CI toolchain missing"):
            _render_and_build("uuid", vm_dir, {}, [])
        assert calls == []


class TestDeriveNetworkFlagsOpenvpnContainer:
    def test_openvpn_container_uses_bridge_network(self) -> None:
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
        flags = _derive_network_flags(cfg)
        assert "workspace-vm-net" in flags
        assert "--device" in flags
        assert "/dev/net/tun" in flags


class TestConfigSha256String:
    def test_hashes_raw_string(self) -> None:
        digest = _config_sha256('{"components":["opencode"]}')
        assert len(digest) == _SHA256_HEX_LEN
        assert digest == _config_sha256('{"components":["opencode"]}')


class TestRemoveHostsEntry:
    def test_removes_matching_line(self, tmp_path: Path, monkeypatch) -> None:
        hosts = tmp_path / "hosts"
        hosts.write_text("127.0.0.1 localhost\n10.0.0.1 myuuid.vm.local\n")
        real_path = Path

        def patched_path(arg: str | None = None) -> Path:
            if arg == "/etc/hosts":
                return real_path(hosts)
            if arg is None:
                return real_path()
            return real_path(arg)

        monkeypatch.setattr("workspace.cli.vm_core.Path", patched_path)
        _remove_hosts_entry("myuuid")
        content = hosts.read_text()
        assert "myuuid.vm.local" not in content
        assert "localhost" in content


class TestPodmanErrorOutput:
    def test_writes_stderr_on_failure(self, monkeypatch, capsys) -> None:
        def _fail(*args, **kwargs):
            exc = subprocess.CalledProcessError(1, args[0])
            exc.stderr = "podman failed\n"
            exc.stdout = ""
            raise exc

        monkeypatch.setattr(subprocess, "run", _fail)
        with pytest.raises(subprocess.CalledProcessError):
            _podman("version")
        assert "podman failed" in capsys.readouterr().err


class TestEnsurePodmanMachine:
    def test_noop_on_linux(self, monkeypatch) -> None:
        monkeypatch.setattr(sys, "platform", "linux")
        _ensure_podman_machine()

    def test_raises_when_machine_missing(self, monkeypatch) -> None:
        monkeypatch.setattr(sys, "platform", "darwin")

        def _fail(*args, **kwargs):
            raise subprocess.CalledProcessError(1, args[0])

        monkeypatch.setattr(subprocess, "run", _fail)
        with pytest.raises(_PodmanMachineError, match="not configured"):
            _ensure_podman_machine()

    def test_raises_when_machine_not_running(self, monkeypatch) -> None:
        monkeypatch.setattr(sys, "platform", "darwin")

        def _run(cmd, **kwargs):
            result = MagicMock()
            result.returncode = 0
            if "--format" in cmd:
                result.stdout = "stopped\n"
            else:
                result.stdout = ""
            return result

        monkeypatch.setattr(subprocess, "run", _run)
        with pytest.raises(_PodmanMachineError, match="not running"):
            _ensure_podman_machine()
