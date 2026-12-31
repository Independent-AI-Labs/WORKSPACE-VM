"""Collects OpenCode sessions from this host and its VMs, and restarts idle ones."""

from __future__ import annotations

import os
import shlex
import subprocess
from collections.abc import Sequence
from typing import Literal

import yaml
from pydantic import BaseModel, ConfigDict, Field
from pydantic.alias_generators import to_camel

from workspace.cli.hypervisor.factory import get_backend
from workspace.cli.process import run_result
from workspace.cli.vm_core import _VMS_DIR
from workspace.cli.vpn_core import boot_name, find_workspace_root
from workspace.types.vm import VM_INSTALL_ROOT, VMConfig

HOST = "host"
OC2 = "oc2"
LEFT_ALONE = 3
VM_NODE = f"{VM_INSTALL_ROOT}/.boot-linux/node-env/bin/node"
Kind = Literal["oc", "oc2"]
State = Literal["idle", "running", "waiting", "unknown"]


class _Reply(BaseModel):
    model_config = ConfigDict(alias_generator=to_camel, populate_by_name=True)


class Process(_Reply):
    pid: int
    command: str = ""
    uptime_seconds: int = 0
    rss_kb: int = 0


class Session(_Reply):
    kind: Kind
    db: str
    session_id: str = Field(alias="sessionID")
    pid: int
    state: State
    title: str | None = None
    directory: str | None = None
    detail: str | None = None
    self_: bool = Field(default=False, alias="self")
    uptime_seconds: int = 0
    rss_kb: int = 0


class Router(_Reply):
    kind: Kind
    db: str
    pid: int
    port: int
    clients: int = 0
    can_restart: bool = False
    self_: bool = Field(default=False, alias="self")
    problem: str | None = None
    sessions: list[Session] = []
    source: str = HOST


class Machine(_Reply):
    """What the helper reports for the host or one VM."""

    routers: list[Router] = []
    terminals: list[Process] = []
    unmanaged: list[Process] = []


class Outcome(_Reply):
    result: Literal["restarted", "busy", "failed"]
    detail: str = ""


class Snapshot(_Reply):
    routers: list[Router] = []
    terminals: list[Process] = []
    unmanaged: list[Process] = []
    problems: list[str] = []


def _helper_text() -> str:
    path = find_workspace_root() / "workspace" / "scripts" / "oc-sessions.mjs"
    return path.read_text(encoding="utf-8")


def _node() -> str:
    return str(find_workspace_root() / boot_name() / "node-env" / "bin" / "node")


def _command(node: str, args: Sequence[str]) -> list[str]:
    return [node, "--input-type=module", "-e", _helper_text(), *args]


def _host_env() -> dict[str, str]:
    return {**os.environ, "WORKSPACE_ROOT": str(find_workspace_root())}


def _load_vm(uuid: str) -> VMConfig:
    text = (_VMS_DIR / uuid / "vm.yaml").read_text(encoding="utf-8")
    return VMConfig.model_validate(yaml.safe_load(text))


def run_helper(source: str, *args: str) -> str:
    """Run the helper on the host or inside a VM and return its JSON text."""
    if source in (HOST, OC2):
        command = _command(_node(), args)
        result = run_result(command, env=_host_env(), capture_output=True, text=True)
        if result.returncode != 0:
            raise RuntimeError(result.stderr.strip())
        return result.stdout
    backend = get_backend(_load_vm(source))
    command = _command(VM_NODE, args)
    if backend.backend_name() == "qemu":
        # ssh joins its arguments into one line for the shell of the guest.
        command = [shlex.join(command)]
    try:
        return backend.exec(source, command).stdout
    except subprocess.CalledProcessError as exc:
        lines = (exc.stderr or "").strip().splitlines()
        reason = lines[-1] if lines else f"exit code {exc.returncode}"
        raise RuntimeError(reason) from exc


def running_vms() -> list[str]:
    if not _VMS_DIR.is_dir():
        return []
    found = []
    for path in sorted(_VMS_DIR.iterdir()):
        if path.name.startswith("_") or not (path / "vm.yaml").is_file():
            continue
        if get_backend(_load_vm(path.name)).status(path.name).get("state") == "running":
            found.append(path.name)
    return found


def _collect_host(wanted: str | None, snapshot: Snapshot) -> None:
    machine = Machine.model_validate_json(run_helper(HOST, "list", "registry"))
    for router in machine.routers:
        router.source = HOST if router.kind == "oc" else OC2
        if wanted in (None, router.source):
            snapshot.routers.append(router)
    snapshot.terminals = machine.terminals
    snapshot.unmanaged = machine.unmanaged


def collect(wanted: str | None = None) -> Snapshot:
    """Read every source, or only the wanted one. Unreachable VMs become problems."""
    snapshot = Snapshot()
    if wanted in (None, HOST, OC2):
        _collect_host(wanted, snapshot)
    if wanted not in (HOST, OC2):
        _collect_vms(wanted, snapshot)
    snapshot.problems += [
        f"router {router.source}/{router.db}: {router.problem}"
        for router in snapshot.routers
        if router.problem
    ]
    return snapshot


def _collect_vms(wanted: str | None, snapshot: Snapshot) -> None:
    vms = running_vms()
    if wanted is not None and wanted not in vms:
        msg = f"no running VM named {wanted}; use {HOST}, {OC2} or a name from: vm list"
        raise ValueError(msg)
    for uuid in vms if wanted is None else [wanted]:
        try:
            machine = Machine.model_validate_json(run_helper(uuid, "list", "scan"))
        except RuntimeError as exc:
            snapshot.problems.append(f"VM {uuid} cannot be checked: {exc}")
            continue
        for router in machine.routers:
            router.source = uuid
        snapshot.routers += machine.routers


def restart_session(router: Router, session: Session) -> Outcome:
    args = ("restart", router.kind, str(router.port), session.session_id)
    text = run_helper(router.source, *args, session.directory or "")
    return Outcome.model_validate_json(text)


def restart_router(router: Router) -> Outcome:
    """Restart a whole idle router. VM routers are services, which need root."""
    if router.source not in (HOST, OC2):
        return Outcome(
            result="failed",
            detail="its router is a root service: update the router files in the VM, "
            "then run 'systemctl restart opencode.service' there as root",
        )
    if router.kind == "oc2":
        text = run_helper(OC2, "restart-router", router.db)
        return Outcome.model_validate_json(text)
    script = find_workspace_root() / "workspace" / "scripts" / "oc-router-restart.mjs"
    command = [_node(), str(script), "--db", router.db]
    result = run_result(command, env=_host_env(), capture_output=True, text=True)
    detail = (result.stderr or result.stdout).strip()
    if result.returncode == 0:
        return Outcome(result="restarted", detail=detail)
    busy = result.returncode == LEFT_ALONE
    return Outcome(result="busy" if busy else "failed", detail=detail)
