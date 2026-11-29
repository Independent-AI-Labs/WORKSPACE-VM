"""Unit tests for vm_manager dispatch, create/rebuild/sync and pre-copy."""

from __future__ import annotations

import subprocess
from pathlib import Path
from unittest.mock import MagicMock

import pytest
import yaml as _yaml

from workspace.cli.vm_build import _pre_copy_files
from workspace.cli.vm_core import PodmanNotDeployedError, _podman_argv
from workspace.cli.vm_main import main
from workspace.cli.vm_manager import (
    create,
    install_issues,
    rebuild,
    unknown_components,
)
from workspace.cli.vm_sync import sync
from workspace.types.vm import VMConfig

# Create/rebuild stage repos from the host: use a fake checkout, never the real one.
pytestmark = pytest.mark.usefixtures("vm_host_root")


class TestVMMainDispatch:
    """In-process tests for vm_main.main()."""

    def test_no_args(self) -> None:
        assert main([]) == 1

    def test_create_missing_args(self) -> None:
        assert main(["create"]) == 1

    def test_rebuild_missing_args(self) -> None:
        assert main(["rebuild"]) == 1

    def test_sync_missing_args(self) -> None:
        assert main(["sync"]) == 1

    def test_unknown_subcommand(self) -> None:
        assert main(["nonexistent"]) == 1

    def test_create_with_config(self, tmp_path: Path, monkeypatch) -> None:
        monkeypatch.setattr(subprocess, "run", _fake_subprocess_run)
        monkeypatch.setattr("workspace.cli.vm_core._podman", _fake_podman_run)
        monkeypatch.setattr(
            "workspace.cli.hypervisor.podman_backend._ensure_podman_machine",
            lambda: None,
        )
        monkeypatch.setattr("workspace.cli.vm_build._get_uid", lambda: "1000")
        _patch_vms_dir(monkeypatch, tmp_path)
        cfg = tmp_path / "test.yaml"
        cfg.write_text("components: [opencode]")

        rc = main(["create", str(cfg)])
        assert rc == 0

    def test_rebuild_with_uuid(self, tmp_path: Path, monkeypatch) -> None:
        monkeypatch.setattr(subprocess, "run", _fake_subprocess_run)
        monkeypatch.setattr("workspace.cli.vm_core._podman", _fake_podman_run)
        monkeypatch.setattr(
            "workspace.cli.vm_manager._ensure_podman_machine", lambda: None
        )
        monkeypatch.setattr("workspace.cli.vm_build._get_uid", lambda: "1000")
        vms_dir = _patch_vms_dir(monkeypatch, tmp_path)
        vm_dir = vms_dir / "test-uuid"
        vm_dir.mkdir(parents=True, exist_ok=True)
        (vm_dir / "vm.yaml").write_text("components: [opencode]")
        (vm_dir / "password").write_text("a" * 32)
        (vm_dir / "certs").mkdir(exist_ok=True)

        rc = main(["rebuild", "test-uuid"])
        assert rc == 0

    def test_sync_with_uuid(self, tmp_path: Path, monkeypatch) -> None:
        monkeypatch.setattr(subprocess, "run", _fake_subprocess_run)
        monkeypatch.setattr("workspace.cli.vm_core._podman", _fake_podman_run)
        vms_dir = _patch_vms_dir(monkeypatch, tmp_path)
        monkeypatch.setattr("workspace.cli.vm_core._VMS_DIR", vms_dir)
        vm_dir = vms_dir / "test-sync"
        vm_dir.mkdir(parents=True, exist_ok=True)
        (vm_dir / "vm.yaml").write_text(
            _yaml.dump({"components": ["opencode"], "sync": [{"dir": str(tmp_path)}]})
        )

        rc = main(["sync", "test-sync"])
        assert rc == 0


class TestVMManagerCreate:
    def test_create_monkeypatched(self, tmp_path: Path, monkeypatch) -> None:
        monkeypatch.setattr(subprocess, "run", _fake_subprocess_run)
        monkeypatch.setattr("workspace.cli.vm_core._podman", _fake_podman_run)
        monkeypatch.setattr(
            "workspace.cli.hypervisor.podman_backend._ensure_podman_machine",
            lambda: None,
        )
        monkeypatch.setattr("workspace.cli.vm_build._get_uid", lambda: "1000")
        _patch_vms_dir(monkeypatch, tmp_path)
        cfg = tmp_path / "test.yaml"
        cfg.write_text("components: [opencode]")

        create(str(cfg))

    def test_unknown_component_rejected_before_backend(
        self, tmp_path: Path, monkeypatch, capsys
    ) -> None:
        called: list[str] = []
        monkeypatch.setattr(
            "workspace.cli.vm_manager.get_backend",
            lambda _cfg: called.append("backend"),
        )
        cfg = tmp_path / "test.yaml"
        cfg.write_text("components: [uv, git, nope]")
        with pytest.raises(SystemExit) as exc:
            create(str(cfg))
        assert exc.value.code == 1
        assert called == []
        assert "unknown component(s): git, nope" in capsys.readouterr().err

    def test_unknown_components_helper(self) -> None:
        assert unknown_components(["uv", "python", "node", "opencode"]) == []
        assert unknown_components(["git"]) == ["git"]

    def test_install_issues_cover_repos_and_aux(self, vm_host_root: Path) -> None:
        cfg = VMConfig.model_validate(
            {
                "components": ["uv", "workspace-portal"],
                "aux": {
                    "storage-fast-provision": {"enabled": True},
                    "diagnostics": {"enabled": True, "args": {"nope": "x"}},
                },
            }
        )
        issues = install_issues(cfg, vm_host_root)
        assert any("workspace-portal" in i and "make ensure-repos" in i for i in issues)
        assert any("storage-fast-provision needs root scope" in i for i in issues)
        assert any("unknown arg for aux feature diagnostics: nope" in i for i in issues)

    def test_install_issues_empty_for_valid_config(self, vm_host_root: Path) -> None:
        cfg = VMConfig.model_validate(
            {"components": ["opencode"], "aux": {"moderator": {"enabled": True}}}
        )
        assert install_issues(cfg, vm_host_root) == []

    def test_podman_requires_opencode(self, vm_host_root: Path) -> None:
        cfg = VMConfig.model_validate({"components": ["uv"]})
        assert install_issues(cfg, vm_host_root) == [
            "component opencode is required (the VM runs its service)"
        ]
        qemu = VMConfig.model_validate(
            {"components": ["uv"], "isolation": {"backend": "qemu"}}
        )
        assert install_issues(qemu, vm_host_root) == []

    def test_missing_repo_rejected_before_backend(
        self, tmp_path: Path, monkeypatch, capsys
    ) -> None:
        called: list[str] = []
        monkeypatch.setattr(
            "workspace.cli.vm_manager.get_backend",
            lambda _cfg: called.append("backend"),
        )
        cfg = tmp_path / "test.yaml"
        cfg.write_text("components: [uv, workspace-rp]")
        with pytest.raises(SystemExit) as exc:
            create(str(cfg))
        assert exc.value.code == 1
        assert called == []
        assert "workspace-rp (projects/WORKSPACE-RP)" in capsys.readouterr().err


class TestVMManagerRebuild:
    def test_rebuild_monkeypatched(self, tmp_path: Path, monkeypatch) -> None:
        monkeypatch.setattr(subprocess, "run", _fake_subprocess_run)
        monkeypatch.setattr("workspace.cli.vm_core._podman", _fake_podman_run)
        monkeypatch.setattr(
            "workspace.cli.vm_manager._ensure_podman_machine", lambda: None
        )
        monkeypatch.setattr("workspace.cli.vm_build._get_uid", lambda: "1000")
        vms_dir = _patch_vms_dir(monkeypatch, tmp_path)
        vm_dir = vms_dir / "test-uuid"
        vm_dir.mkdir(parents=True, exist_ok=True)
        (vm_dir / "vm.yaml").write_text("components: [opencode]")
        (vm_dir / "password").write_text("a" * 32)
        (vm_dir / "certs").mkdir(exist_ok=True)

        rebuild("test-uuid")


class TestVMManagerSync:
    def test_missing_vm_yaml(self) -> None:
        with pytest.raises(SystemExit) as exc:
            sync("nonexistent-uuid-12345")
        assert exc.value.code == 1

    def test_sync_monkeypatched(self, tmp_path: Path, monkeypatch) -> None:
        monkeypatch.setattr(subprocess, "run", _fake_subprocess_run)
        monkeypatch.setattr("workspace.cli.vm_core._podman", _fake_podman_run)
        vms_dir = _patch_vms_dir(monkeypatch, tmp_path)
        monkeypatch.setattr("workspace.cli.vm_core._VMS_DIR", vms_dir)
        vm_dir = vms_dir / "test-sync"
        vm_dir.mkdir(parents=True, exist_ok=True)
        (vm_dir / "vm.yaml").write_text(
            _yaml.dump({"components": ["opencode"], "sync": [{"dir": str(tmp_path)}]})
        )
        sync("test-sync")


class TestPreCopyFiles:
    def test_empty_files(self) -> None:
        cfg = VMConfig.model_validate({"components": ["opencode"]})
        _pre_copy_files(cfg, "test-uuid")

    def _cfg(self, src: Path) -> VMConfig:
        return VMConfig.model_validate(
            {"components": ["opencode"], "files": [{"src": str(src), "dst": "/a"}]}
        )

    def _patch(self, monkeypatch, run) -> None:
        monkeypatch.setattr(
            "workspace.cli.vm_build._podman_argv", lambda *a: ["podman", *a]
        )
        monkeypatch.setattr("workspace.cli.vm_build.subprocess.run", run)

    def test_copies_file_into_volume(self, tmp_path: Path, monkeypatch) -> None:
        src = tmp_path / "f.txt"
        src.write_text("hi")
        mount = tmp_path / "mnt"
        self._patch(
            monkeypatch,
            lambda args, **_k: subprocess.CompletedProcess(args, 0, f"{mount}\n", ""),
        )
        _pre_copy_files(self._cfg(src), "u")
        assert (mount / "a").read_text() == "hi"

    def test_inspect_failure_fails_create(self, tmp_path: Path, monkeypatch) -> None:
        def _fail(args, **_k):
            raise subprocess.CalledProcessError(125, args, stderr="no such volume")

        self._patch(monkeypatch, _fail)
        with pytest.raises(subprocess.CalledProcessError):
            _pre_copy_files(self._cfg(tmp_path), "u")

    def test_missing_source_fails_create(self, tmp_path: Path, monkeypatch) -> None:
        out = f"{tmp_path}\n"
        self._patch(
            monkeypatch,
            lambda args, **_k: subprocess.CompletedProcess(args, 0, out, ""),
        )
        with pytest.raises(FileNotFoundError, match="source not found"):
            _pre_copy_files(self._cfg(tmp_path / "missing"), "u")


class TestPodmanArgv:
    def test_uses_deployed_binary(self, tmp_path: Path, monkeypatch) -> None:
        (tmp_path / "podman").write_text("#!/bin/sh\n")
        monkeypatch.setattr("workspace.cli.vm_core._DEPLOYED_BOOT_BIN", tmp_path)
        assert _podman_argv("ps", "-a") == [str(tmp_path / "podman"), "ps", "-a"]

    def test_missing_binary_raises(self, tmp_path: Path, monkeypatch) -> None:
        monkeypatch.setattr("workspace.cli.vm_core._DEPLOYED_BOOT_BIN", tmp_path)
        with pytest.raises(PodmanNotDeployedError):
            _podman_argv("ps")


def _fake_subprocess_run(*args, **kwargs):
    class _Result:
        returncode = 0
        stdout = "12345\n"
        stderr = ""

    return _Result()


def _fake_podman_run(*args, **kwargs):
    class _Result:
        returncode = 0
        stdout = "healthy\n"
        stderr = ""

    return _Result()


def _patch_vms_dir(monkeypatch, tmp_path: Path) -> MagicMock:
    vms_dir = tmp_path / ".vms"
    vms_dir.mkdir(exist_ok=True)
    # Every module that imported _VMS_DIR by name: a miss writes fake VMs
    # into the real store (WS_VM_DIR), as podman_backend once did.
    for module in ("vm_core", "vm_manager", "vm_sync", "hypervisor.podman_backend"):
        monkeypatch.setattr(f"workspace.cli.{module}._VMS_DIR", vms_dir)
    return vms_dir
