"""Unit tests for podman_backend."""

from __future__ import annotations

import subprocess
from pathlib import Path
from unittest.mock import MagicMock

import pytest

from workspace.cli.hypervisor import podman_backend as pb
from workspace.cli.hypervisor.podman_backend import PodmanBackend
from workspace.types.vm import VMConfig


def _run_result(
    args: list[str],
    returncode: int,
    stdout: str = "",
    stderr: str = "",
    *,
    check: bool = False,
) -> subprocess.CompletedProcess[str]:
    """Model subprocess.run: check=True raises on a non-zero exit."""
    if check and returncode != 0:
        raise subprocess.CalledProcessError(returncode, args, stdout, stderr)
    return subprocess.CompletedProcess(args, returncode, stdout, stderr)


def test_remove_volume_swallows_stderr(monkeypatch: pytest.MonkeyPatch) -> None:
    err = subprocess.CalledProcessError(1, "podman", stderr="busy")

    def _raise(*_a: object, **_k: object) -> None:
        raise err

    writes: list[str] = []
    monkeypatch.setattr(pb.subprocess, "run", _raise)
    monkeypatch.setattr(pb.sys.stderr, "write", writes.append)
    pb._remove_volume("vol-name")
    assert writes == ["busy"]


def test_purge_volumes_calls_remove(monkeypatch: pytest.MonkeyPatch) -> None:
    removed: list[str] = []
    monkeypatch.setattr(pb, "_remove_volume", removed.append)
    pb._purge_volumes("uuid-1")
    assert removed == [
        "uuid-1-workspace",
        "uuid-1-transcripts",
        "uuid-1-cache",
    ]


def test_ssh_endpoint_not_implemented() -> None:
    with pytest.raises(NotImplementedError, match="podman backend"):
        PodmanBackend().ssh_endpoint("uuid")


def test_destroy_running_purges_volumes(monkeypatch: pytest.MonkeyPatch) -> None:
    backend = PodmanBackend()
    monkeypatch.setattr(backend, "status", lambda _uuid: {"state": "running"})
    podman_calls: list[tuple[str, ...]] = []

    def _fake_podman(*args: str) -> MagicMock:
        podman_calls.append(args)
        result = MagicMock()
        result.stdout = ""
        return result

    monkeypatch.setattr(pb, "_podman", _fake_podman)
    monkeypatch.setattr(
        pb.subprocess,
        "run",
        lambda *_a, **_k: subprocess.CompletedProcess("podman", 0, "", ""),
    )
    monkeypatch.setattr(pb, "_remove_hosts_entry", lambda _uuid: None)
    purged: list[str] = []
    monkeypatch.setattr(pb, "_purge_volumes", purged.append)
    secrets_removed: list[str] = []
    monkeypatch.setattr(pb, "remove_runtime_secrets", secrets_removed.append)

    backend.destroy("uuid-1", purge=True)
    assert ("rm", "-f", "uuid-1") in podman_calls
    assert purged == ["uuid-1"]
    assert secrets_removed == ["uuid-1"]


def _stub_destroy_deps(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, state: str
) -> tuple[PodmanBackend, list[tuple[str, ...]]]:
    backend = PodmanBackend()
    monkeypatch.setattr(backend, "status", lambda _uuid: {"state": state})
    monkeypatch.setattr(pb, "_VMS_DIR", tmp_path)
    calls: list[tuple[str, ...]] = []
    monkeypatch.setattr(pb, "_podman", lambda *a: calls.append(a))
    monkeypatch.setattr(
        pb.subprocess,
        "run",
        lambda *_a, **_k: subprocess.CompletedProcess("podman", 0, "", ""),
    )
    monkeypatch.setattr(pb, "_remove_hosts_entry", lambda _uuid: None)
    monkeypatch.setattr(pb, "_purge_volumes", lambda _uuid: None)
    monkeypatch.setattr(pb, "remove_runtime_secrets", lambda _uuid: None)
    return backend, calls


def test_destroy_absent_container_skips_rm_and_purges_vm_dir(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    (tmp_path / "uuid-1").mkdir()
    (tmp_path / "uuid-1" / "vm.yaml").write_text("components: [opencode]\n")
    backend, calls = _stub_destroy_deps(monkeypatch, tmp_path, "absent")

    backend.destroy("uuid-1", purge=True)

    assert calls == []
    assert "no container for uuid-1" in capsys.readouterr().err
    assert not (tmp_path / "uuid-1").exists()


def test_destroy_without_purge_keeps_vm_dir(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    (tmp_path / "uuid-1").mkdir()
    backend, calls = _stub_destroy_deps(monkeypatch, tmp_path, "stopped")

    backend.destroy("uuid-1")

    assert calls == [("rm", "uuid-1")]
    assert (tmp_path / "uuid-1").is_dir()


def test_create_failure_rolls_back_and_reraises(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(pb, "_VMS_DIR", tmp_path)
    monkeypatch.setattr(pb, "_ensure_podman_machine", lambda: None)
    monkeypatch.setattr(pb, "uuid7", lambda: "u-1")
    monkeypatch.setattr(pb, "_podman_argv", lambda *a: ["podman", *a])
    build_err = subprocess.CalledProcessError(1, "podman build")

    def _fail(*_a: object) -> None:
        (tmp_path / "u-1" / "Dockerfile").write_text("partial")
        raise build_err

    backend = PodmanBackend()
    monkeypatch.setattr(backend, "_provision", _fail)
    runs: list[list[str]] = []

    def _fake_run(
        args: list[str], **kwargs: object
    ) -> subprocess.CompletedProcess[str]:
        runs.append(args)
        # Only the cache volume was created before the failure.
        is_exists = args[:3] == ["podman", "volume", "exists"]
        rc = 1 if is_exists and not args[3].endswith("-cache") else 0
        return _run_result(args, rc, check=bool(kwargs.get("check")))

    monkeypatch.setattr(pb.subprocess, "run", _fake_run)
    hosts: list[str] = []
    monkeypatch.setattr(pb, "_remove_hosts_entry", hosts.append)
    secrets_removed: list[str] = []
    monkeypatch.setattr(pb, "remove_runtime_secrets", secrets_removed.append)

    with pytest.raises(subprocess.CalledProcessError) as caught:
        backend.create("cfg.yaml", VMConfig.model_validate({"components": []}))

    assert caught.value is build_err
    assert secrets_removed == ["u-1"]
    assert not (tmp_path / "u-1").exists()
    assert ["podman", "rm", "-f", "--ignore", "u-1"] in runs
    assert ["podman", "rmi", "-f", "--ignore", "workspace-vm:u-1"] in runs
    assert ["podman", "volume", "rm", "-f", "u-1-cache"] in runs
    assert ["podman", "volume", "rm", "-f", "u-1-workspace"] not in runs
    assert hosts == ["u-1"]


def test_rollback_reports_secret_cleanup_failure_and_still_removes_dir(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    vm_dir = tmp_path / "u-2"
    vm_dir.mkdir()
    monkeypatch.setattr(pb, "_podman_argv", lambda *a: ["podman", *a])
    monkeypatch.setattr(
        pb.subprocess,
        "run",
        lambda args, **kwargs: _run_result(args, 1, check=bool(kwargs.get("check"))),
    )
    monkeypatch.setattr(pb, "_remove_hosts_entry", lambda _u: None)

    def _fail(_uuid: str) -> None:
        raise subprocess.CalledProcessError(125, "podman secret ls")

    monkeypatch.setattr(pb, "remove_runtime_secrets", _fail)
    writes: list[str] = []
    monkeypatch.setattr(pb.sys.stderr, "write", writes.append)

    pb._rollback_create("u-2", vm_dir)

    assert "vm: rollback: SSH secrets of u-2: rc=125\n" in writes
    assert not vm_dir.exists()


def test_rollback_step_reports_failure(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(
        pb.subprocess,
        "run",
        lambda args, **kwargs: _run_result(
            args, 2, "", "denied", check=bool(kwargs.get("check"))
        ),
    )
    writes: list[str] = []
    monkeypatch.setattr(pb.sys.stderr, "write", writes.append)
    pb._rollback_step(["podman", "rm", "x"])
    assert writes == ["vm: rollback: podman rm x: denied\n"]


def test_volume_exists_absent_is_not_an_error(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(pb, "_podman_argv", lambda *a: ["podman", *a])
    monkeypatch.setattr(
        pb.subprocess,
        "run",
        lambda args, **kwargs: _run_result(args, 1, check=bool(kwargs.get("check"))),
    )
    writes: list[str] = []
    monkeypatch.setattr(pb.sys.stderr, "write", writes.append)
    assert pb._volume_exists("vol") is False
    assert writes == []


def test_volume_exists_present(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(pb, "_podman_argv", lambda *a: ["podman", *a])
    monkeypatch.setattr(
        pb.subprocess,
        "run",
        lambda args, **kwargs: _run_result(args, 0, check=bool(kwargs.get("check"))),
    )
    assert pb._volume_exists("vol") is True


def test_volume_exists_reports_unexpected_failure(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(pb, "_podman_argv", lambda *a: ["podman", *a])
    monkeypatch.setattr(
        pb.subprocess,
        "run",
        lambda args, **kwargs: _run_result(
            args, 125, "", "store unavailable", check=bool(kwargs.get("check"))
        ),
    )
    writes: list[str] = []
    monkeypatch.setattr(pb.sys.stderr, "write", writes.append)
    assert pb._volume_exists("vol") is False
    assert writes == ["vm: rollback: volume exists vol: store unavailable\n"]


def test_status_absent_container_reports_absent(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A stale .vms dir whose container no longer exists must not crash
    `vm list` - it reports state=absent."""

    def _missing(*_args: str, **_kwargs: bool) -> None:
        raise subprocess.CalledProcessError(125, "podman")

    monkeypatch.setattr(pb, "_podman", _missing)
    assert PodmanBackend().status("gone-uuid") == {
        "state": "absent",
        "backend": "podman",
    }
