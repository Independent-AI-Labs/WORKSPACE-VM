"""Unit tests for qemu_provision."""

from __future__ import annotations

import subprocess
from pathlib import Path
from unittest.mock import MagicMock

import pytest

from workspace.cli.hypervisor import qemu_provision as qp
from workspace.cli.vm_provision_spec import InstallFiles
from workspace.types.vm import VMConfig

_MIN_SSH_CALLS = 2


def _cfg(profile: str) -> VMConfig:
    return VMConfig.model_validate(
        {
            "components": ["uv"],
            "isolation": {
                "backend": "qemu",
                "qemu": {"guest_arch": "aarch64", "provision": profile},
            },
        }
    )


def test_provision_guest_runs_pipeline(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    calls: list[str] = []

    def _fake_ssh(
        _ssh: qp._SshSession,
        script: str,
        *,
        timeout: int,
        log,
        raise_on_error: bool = True,
    ) -> subprocess.CompletedProcess[str]:
        calls.append(script[:40])
        return subprocess.CompletedProcess("ssh", 0, "ok", "")

    monkeypatch.setattr(qp, "_wait_ro_mount", lambda *_a, **_k: None)
    monkeypatch.setattr(qp, "_ssh_run", _fake_ssh)
    monkeypatch.setattr(qp.os.environ, "get", lambda key, default=None: default)

    files = InstallFiles(
        install_defaults=tmp_path / "defaults.yaml",
        aux_defaults=tmp_path / "aux.yaml",
    )
    scps: list[str] = []
    monkeypatch.setattr(
        qp, "_scp_file", lambda _s, _l, remote: scps.append(str(remote))
    )
    qp.provision_guest(
        cfg=_cfg("guard"),
        vm_dir=tmp_path,
        ssh_port=55000,
        ssh_key=tmp_path / "key",
        install_files=files,
    )
    assert len(calls) >= _MIN_SSH_CALLS
    assert (tmp_path / "provision.log").is_file()
    assert scps == [
        "/opt/workspace/vm-install-defaults.yaml",
        "/opt/workspace/vm-install-aux-defaults.yaml",
    ]


def test_provision_guest_none_is_noop(tmp_path: Path) -> None:
    qp.provision_guest(
        cfg=_cfg("none"),
        vm_dir=tmp_path,
        ssh_port=55000,
        ssh_key=tmp_path / "key",
        install_files=InstallFiles(
            install_defaults=tmp_path / "d.yaml", aux_defaults=tmp_path / "a.yaml"
        ),
    )


def test_build_rsync_script_guard_profile() -> None:
    script = qp._build_rsync_script("guard", ["uv"])
    assert "projects/WORKSPACE-GUARD/" in script
    assert "projects/WORKSPACE-CI/" in script
    assert "projects/WORKSPACE-DATAOPS/" not in script
    assert "scripts/e2e/" in script
    assert "rsync -a" in script
    assert "/opt/workspace/projects" in script.splitlines()[1]
    assert "/opt/workspace/scripts" in script.splitlines()[1]
    assert "chown -R workspace:workspace /opt/workspace" in script
    assert (
        "find /opt/workspace/projects/WORKSPACE-GUARD/config -type f -name '*.yaml'"
        in script
    )
    assert "-exec chown root:root {} +" in script


def test_build_rsync_script_full_ci_uses_shared_spec() -> None:
    script = qp._build_rsync_script("full-ci", ["uv", "browser"])
    assert "projects/WORKSPACE-CI/" in script
    assert "projects/WORKSPACE-DATAOPS/" in script
    assert "projects/WORKSPACE-GUARD/" in script
    assert "projects/WORKSPACE-BROWSER/" in script
    assert "/mnt/workspace-ro/res/" in script
    project_lines = [
        line for line in script.splitlines() if "/mnt/workspace-ro/projects/" in line
    ]
    assert project_lines
    assert all("--exclude=.git/" not in line for line in project_lines)
    assert "WORKSPACE-GUARD/config" not in script


def test_build_rsync_script_full_ci_skips_unselected_repo() -> None:
    script = qp._build_rsync_script("full-ci", ["uv"])
    assert "projects/WORKSPACE-BROWSER/" not in script


def test_build_rsync_script_checkout_excludes_git() -> None:
    script = qp._build_rsync_script("full-ci", ["uv"])
    checkout = [
        line for line in script.splitlines() if "/mnt/workspace-ro/tests/" in line
    ]
    assert checkout
    assert "--exclude=.git/" in checkout[0]


def test_build_guard_trust_script() -> None:
    script = qp._build_guard_trust_script()
    assert "chown -R root:root /opt/workspace" in script
    assert "chmod -R go-w /opt/workspace" in script


def test_build_install_script_guard_skips_install_ci() -> None:
    script = qp._build_install_script("guard", [])
    assert "make init" in script
    assert "install-ci" not in script


def test_build_install_script_full_ci_runs_install_ci() -> None:
    script = qp._build_install_script("full-ci", [])
    assert 'export CI_WORKSPACE_ROOT="/opt/workspace"' in script
    assert 'PLAYWRIGHT_BROWSERS_PATH="/opt/workspace/.boot-linux/' in script
    assert (
        "make install-ci INSTALL_DEFAULTS=/opt/workspace/vm-install-defaults.yaml "
        "AUX_DEFAULTS=/opt/workspace/vm-install-aux-defaults.yaml "
        "WORKSPACE_REPOS_STAGED=1"
    ) in script


def test_build_install_script_installs_extra_apt() -> None:
    script = qp._build_install_script("full-ci", ["acl", "htop"])
    assert "apt-get install -y --no-install-recommends acl htop" in script
    assert script.index("apt-get install") < script.index("make init")


def test_build_install_script_empty_extra_apt_adds_no_apt() -> None:
    script = qp._build_install_script("full-ci", [])
    assert "apt-get" not in script


def test_build_install_script_quotes_extra_apt_names() -> None:
    script = qp._build_install_script("guard", ["acl; touch /tmp/pwned"])
    assert "'acl; touch /tmp/pwned'" in script
    apt = "apt-get install -y --no-install-recommends"
    assert f"{apt} 'acl; touch /tmp/pwned'" in script


def test_wait_ro_mount_success(monkeypatch: pytest.MonkeyPatch) -> None:
    ssh = qp._SshSession(55000, Path("/tmp/key"))
    responses = [
        subprocess.CompletedProcess("ssh", 1, "", ""),
        subprocess.CompletedProcess("ssh", 0, "ok", ""),
    ]

    def _fake_ssh(*_a: object, **_k: object) -> subprocess.CompletedProcess[str]:
        return responses.pop(0)

    logs: list[str] = []
    monkeypatch.setattr(qp, "_ssh_run", _fake_ssh)
    qp._wait_ro_mount(ssh, timeout=10, log=logs.append)
    assert any("ready" in line for line in logs)


def test_wait_ro_mount_timeout(monkeypatch: pytest.MonkeyPatch) -> None:
    ssh = qp._SshSession(55000, Path("/tmp/key"))
    monkeypatch.setattr(
        qp,
        "_ssh_run",
        lambda *_a, **_k: subprocess.CompletedProcess("ssh", 1, "", ""),
    )
    monkeypatch.setattr(qp.time, "monotonic", MagicMock(side_effect=[0, 0, 200]))
    with pytest.raises(TimeoutError, match="timed out"):
        qp._wait_ro_mount(ssh, timeout=1, log=lambda _m: None)


def test_ssh_run_raises_on_failure(monkeypatch: pytest.MonkeyPatch) -> None:
    ssh = qp._SshSession(55000, Path("/tmp/key"))
    monkeypatch.setattr(
        qp.proc,
        "run_result",
        lambda *_a, **_k: subprocess.CompletedProcess("ssh", 2, "", "fail"),
    )
    with pytest.raises(subprocess.CalledProcessError):
        qp._ssh_run(ssh, "false", timeout=5, log=lambda _m: None)
