"""Tests for VM session collection and for choosing what oc-restart may stop."""

from __future__ import annotations

import argparse
import shlex
import subprocess
from pathlib import Path

import pytest

from workspace.cli import oc_restart, oc_sessions
from workspace.cli.oc_sessions import Router, Session
from workspace.cli.process import run
from workspace.cli.vpn_core import boot_name, find_workspace_root

VM = "vm-one"
NODE = find_workspace_root() / boot_name() / "node-env" / "bin" / "node"


class LocalGuest:
    """Runs guest commands on this machine the way each backend passes them on."""

    def __init__(self, name: str) -> None:
        self.name = name

    def backend_name(self) -> str:
        return self.name

    def status(self, _uuid: str) -> dict[str, str]:
        return {"state": "running"}

    def exec(self, _uuid: str, cmd: list[str]) -> subprocess.CompletedProcess[str]:
        # ssh hands one joined line to the guest shell; podman keeps the arguments.
        command = ["/bin/bash", "-c", " ".join(cmd)] if self.name == "qemu" else cmd
        return run(command, capture_output=True, text=True)


def _use_guest(monkeypatch: pytest.MonkeyPatch, root: Path, guest: LocalGuest) -> None:
    (root / VM).mkdir()
    (root / VM / "vm.yaml").touch()
    monkeypatch.setattr(oc_sessions, "_VMS_DIR", root)
    monkeypatch.setattr(oc_sessions, "_load_vm", lambda _uuid: None)
    monkeypatch.setattr(oc_sessions, "get_backend", lambda _config: guest)


@pytest.mark.parametrize("backend", ["podman", "qemu"])
def test_helper_runs_in_a_vm_through_each_backend(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, backend: str
) -> None:
    _use_guest(monkeypatch, tmp_path, LocalGuest(backend))
    monkeypatch.setattr(oc_sessions, "VM_NODE", str(NODE))

    snapshot = oc_sessions.collect(VM)

    assert not [item for item in snapshot.problems if item.startswith("VM ")]
    assert {router.source for router in snapshot.routers} <= {VM}


def test_unreachable_vm_is_a_problem(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    _use_guest(monkeypatch, tmp_path, LocalGuest("qemu"))
    monkeypatch.setattr(oc_sessions, "VM_NODE", shlex.quote(str(tmp_path / "missing")))

    snapshot = oc_sessions.collect(VM)

    assert snapshot.routers == []
    assert len(snapshot.problems) == 1
    assert VM in snapshot.problems[0]


def test_unknown_source_is_refused(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    monkeypatch.setattr(oc_sessions, "_VMS_DIR", tmp_path)
    with pytest.raises(ValueError, match="no running VM named nowhere"):
        oc_sessions.collect("nowhere")


def test_vm_router_restart_is_left_to_the_operator() -> None:
    router = Router(kind="oc", db="a.db", pid=1, port=2, source=VM)
    outcome = oc_sessions.restart_router(router)
    assert outcome.result == "failed"
    assert "as root" in outcome.detail


def _units(can_restart: bool, session: list[str] | None) -> list[oc_restart.Unit]:
    sessions = [
        Session(kind="oc", db="a.db", session_id=name, pid=3, state=state)
        for name, state in (("ses_a", "idle"), ("ses_b", "running"))
    ]
    router = Router(kind="oc", db="a.db", pid=1, port=2, can_restart=can_restart)
    router.sessions = sessions
    args = argparse.Namespace(db=None, session=session, routers=False)
    snapshot = oc_sessions.Snapshot(routers=[router])
    return [
        unit
        for unit in oc_restart.select(snapshot, args)
        if not oc_restart._covers_unnamed(unit, args)
    ]


def test_old_router_restarts_only_when_all_its_sessions_are_idle() -> None:
    assert [unit.idle for unit in _units(True, None)] == [True, False]
    assert [unit.idle for unit in _units(False, None)] == [False]


def test_old_router_is_kept_when_only_one_of_its_sessions_is_named() -> None:
    assert [unit.sessions[0].session_id for unit in _units(True, ["ses_a"])] == [
        "ses_a"
    ]
    assert _units(False, ["ses_a"]) == []
