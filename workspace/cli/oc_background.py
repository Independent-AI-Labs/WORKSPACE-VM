"""Background job management for the oc wrapper."""

from __future__ import annotations

import json
import os
import re
import secrets
import shutil
import subprocess
import sys
import tempfile
import time
from datetime import UTC, datetime
from pathlib import Path
from typing import NamedTuple, NoReturn

from workspace.cli import oc_job_run

JOBS_SLICE = "workspace-jobs.slice"
JOB_ID_RE = re.compile(r"^[0-9]{8}-[0-9]{6}-[0-9a-f]{6}$")
CLI_ENTRYPOINT_ARGS = 2
TERMINAL_STATES = frozenset({"succeeded", "failed", "cancelled", "interrupted"})
RUNNING_STATES = frozenset({"active", "activating", "reloading", "deactivating"})
FORWARDED_ENV = (
    "HOME",
    "USER",
    "LOGNAME",
    "PATH",
    "LANG",
    "LC_ALL",
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
    "XDG_STATE_HOME",
    "XDG_RUNTIME_DIR",
    "OPENCODE_BINARY",
    "OPENCODE_DB",
    "OPENCODE_CONFIG_DIR",
    "OC_THINKING_EFFORT",
    "BOOT_LINUX_DIR",
    "BOOT_MACOS_DIR",
)
USAGE = """oc bg - run an opencode agent task as a supervised background job
Usage:
  oc bg start [oc options] -- <task...>
  oc bg list
  oc bg status <id>
  oc bg logs <id> [journalctl args...]
  oc bg wait <id>
  oc bg cancel <id>
  oc bg rm <id>
"""


class OcBackgroundError(RuntimeError):
    """Raised when a background job operation cannot be completed."""


class Job(NamedTuple):
    id: str
    unit: str
    entrypoint: str
    cwd: str
    created_at: str


class JobStatus(NamedTuple):
    id: str
    unit: str
    state: str
    result: str
    exit_code: int | None
    created_at: str
    cwd: str
    load_state: str
    active_state: str


def _fail(message: str) -> NoReturn:
    raise OcBackgroundError(message)


def _state_root() -> Path:
    base = os.environ.get("XDG_STATE_HOME")
    if base:
        return Path(base) / "workspace-oc" / "jobs"
    return Path.home() / ".local" / "state" / "workspace-oc" / "jobs"


def _validate_job_id(job_id: str) -> str:
    if not JOB_ID_RE.fullmatch(job_id):
        _fail(f"invalid job id: {job_id}")
    return job_id


def _job_dir(job_id: str) -> Path:
    return _state_root() / _validate_job_id(job_id)


def _now_utc() -> datetime:
    return datetime.now(UTC)


def _iso_now() -> str:
    return _now_utc().isoformat().replace("+00:00", "Z")


def _atomic_write_text(path: Path, text: str) -> None:
    fd, tmp_name = tempfile.mkstemp(dir=path.parent, prefix=f".{path.name}.")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            handle.write(text)
            handle.flush()
            os.fsync(handle.fileno())
        os.chmod(tmp_name, 0o600)
        os.replace(tmp_name, path)
    except BaseException:
        Path(tmp_name).unlink(missing_ok=True)
        raise


def _write_job(job: Job) -> None:
    job_dir = _job_dir(job.id)
    payload = {
        "id": job.id,
        "unit": job.unit,
        "entrypoint": job.entrypoint,
        "cwd": job.cwd,
        "created_at": job.created_at,
    }
    _atomic_write_text(job_dir / "job.json", json.dumps(payload, sort_keys=True) + "\n")


def _read_job(job_id: str) -> Job:
    path = _job_dir(job_id) / "job.json"
    try:
        raw_text = path.read_text(encoding="utf-8")
    except FileNotFoundError as exc:
        msg = f"job not found: {job_id}"
        raise OcBackgroundError(msg) from exc
    raw: object = json.loads(raw_text)
    if not isinstance(raw, dict):
        _fail(f"invalid job metadata: {job_id}")
    values: dict[str, str] = {}
    for key in ("id", "unit", "entrypoint", "cwd", "created_at"):
        value = raw.get(key)
        if not isinstance(value, str) or not value:
            _fail(f"invalid job metadata field {key}: {job_id}")
        values[key] = value
    if values["id"] != job_id:
        _fail(f"job metadata id mismatch: {job_id}")
    expected_unit = f"oc-{job_id}.service"
    if values["unit"] != expected_unit:
        _fail(f"job metadata unit mismatch: {job_id}")
    return Job(**values)


def _command(name: str) -> str:
    path = shutil.which(name)
    if path is None:
        _fail(f"{name} not found on PATH")
    return path


def _run(command: list[str]) -> subprocess.CompletedProcess[str]:
    try:
        return subprocess.run(command, check=True, capture_output=True, text=True)
    except FileNotFoundError as exc:
        msg = f"command not found: {command[0]}"
        raise OcBackgroundError(msg) from exc
    except subprocess.CalledProcessError as exc:
        return subprocess.CompletedProcess(
            exc.cmd, exc.returncode, exc.stdout, exc.stderr
        )


def _require_success(
    result: subprocess.CompletedProcess[str], action: str
) -> subprocess.CompletedProcess[str]:
    if result.returncode != 0:
        detail = result.stderr.strip() or result.stdout.strip()
        if not detail:
            detail = f"exit {result.returncode}"
        _fail(f"{action} failed: {detail}")
    return result


def _unit_properties(unit: str) -> dict[str, str]:
    systemctl = _command("systemctl")
    result = _run(
        [
            systemctl,
            "--user",
            "show",
            unit,
            "--property=LoadState",
            "--property=ActiveState",
            "--property=SubState",
            "--property=Result",
            "--property=ExecMainStatus",
        ]
    )
    _require_success(result, f"query {unit}")
    properties: dict[str, str] = {}
    for line in result.stdout.splitlines():
        key, sep, value = line.partition("=")
        if sep:
            properties[key] = value
    if "LoadState" not in properties:
        _fail(f"systemctl returned no state for {unit}")
    return properties


def _exit_code(properties: dict[str, str]) -> int | None:
    raw = properties.get("ExecMainStatus", "")
    if not raw:
        return None
    try:
        return int(raw)
    except ValueError as exc:
        msg = f"invalid ExecMainStatus: {raw}"
        raise OcBackgroundError(msg) from exc


def _classify(properties: dict[str, str], cancelled: bool) -> tuple[str, int | None]:
    load_state = properties.get("LoadState", "")
    active_state = properties.get("ActiveState", "")
    sub_state = properties.get("SubState", "")
    result = properties.get("Result", "")
    exit_code = _exit_code(properties)
    if cancelled:
        return "cancelled", 130
    if load_state == "not-found":
        return "interrupted", 1
    state = "running"
    code: int | None = None
    if active_state == "active" and sub_state == "exited":
        if result == "success":
            state, code = "succeeded", exit_code if exit_code is not None else 0
        else:
            state, code = "failed", exit_code if exit_code not in {None, 0} else 1
    elif active_state in RUNNING_STATES:
        state, code = "running", None
    elif result == "timeout":
        state, code = "failed", 124
    elif result == "success":
        state, code = "succeeded", exit_code if exit_code is not None else 0
    elif result:
        state, code = "failed", exit_code if exit_code not in {None, 0} else 1
    elif active_state == "inactive":
        state, code = "interrupted", 1
    return state, code


def _status(job: Job) -> JobStatus:
    properties = _unit_properties(job.unit)
    cancelled = (_job_dir(job.id) / "cancelled").exists()
    state, exit_code = _classify(properties, cancelled)
    return JobStatus(
        id=job.id,
        unit=job.unit,
        state=state,
        result=properties.get("Result", ""),
        exit_code=exit_code,
        created_at=job.created_at,
        cwd=job.cwd,
        load_state=properties.get("LoadState", ""),
        active_state=properties.get("ActiveState", ""),
    )


def _new_job_id() -> str:
    stamp = _now_utc().strftime("%Y%m%d-%H%M%S")
    return f"{stamp}-{secrets.token_hex(3)}"


def _create_job_dir(job_id: str) -> Path:
    root = _state_root()
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    job_dir = root / job_id
    try:
        job_dir.mkdir(mode=0o700)
    except FileExistsError as exc:
        msg = f"job id collision: {job_id}"
        raise OcBackgroundError(msg) from exc
    os.chmod(job_dir, 0o700)
    return job_dir


def _forward_env_args() -> list[str]:
    args: list[str] = []
    for name in FORWARDED_ENV:
        value = os.environ.get(name)
        if value is not None:
            args.append(f"--setenv={name}={value}")
    return args


def _timeout_property() -> list[str]:
    raw = os.environ.get("OC_BG_TIMEOUT_SEC", "").strip()
    if not raw:
        return []
    if not raw.isdigit() or int(raw) <= 0:
        _fail(f"invalid OC_BG_TIMEOUT_SEC: {raw}")
    return [f"--property=RuntimeMaxSec={raw}"]


def _require_slice() -> None:
    """Without its unit file systemd would create the slice with no memory limit."""
    command = [_command("systemctl"), "--user", "show", JOBS_SLICE]
    result = _require_success(
        _run([*command, "--property=FragmentPath", "--value"]), f"query {JOBS_SLICE}"
    )
    if not result.stdout.strip():
        _fail(f"{JOBS_SLICE} is not installed; run: make install-jobs-slice")


def _start(entrypoint: str, args: list[str]) -> str:
    if "--" not in args:
        _fail("start requires: oc bg start [oc options] -- <task...>")
    separator = args.index("--")
    oc_args = args[:separator] + args[separator + 1 :]
    if not oc_args or separator == len(args) - 1:
        _fail("start requires a task after --")
    if not Path(entrypoint).is_file() or not os.access(entrypoint, os.X_OK):
        _fail(f"entrypoint is not executable: {entrypoint}")
    systemd_run = _command("systemd-run")
    timeout_property = _timeout_property()
    _require_slice()
    job_id = _new_job_id()
    job = Job(
        id=job_id,
        unit=f"oc-{job_id}.service",
        entrypoint=entrypoint,
        cwd=os.getcwd(),
        created_at=_iso_now(),
    )
    job_dir = _create_job_dir(job.id)
    try:
        _write_job(job)
        command = [
            systemd_run,
            "--user",
            f"--unit={job.unit}",
            f"--slice={JOBS_SLICE}",
            f"--description=oc background job {job.id}",
            "--property=KillMode=control-group",
            "--property=TimeoutStopSec=10",
            "--property=RemainAfterExit=yes",
            f"--working-directory={job.cwd}",
            f"--setenv=OC_BACKGROUND_JOB_ID={job.id}",
            *_forward_env_args(),
            *timeout_property,
            "--",
            sys.executable,
            "-P",
            oc_job_run.__file__,
            job.entrypoint,
            *oc_args,
        ]
        result = _run(command)
        if result.returncode != 0:
            detail = result.stderr.strip() or result.stdout.strip()
            if not detail:
                detail = f"exit {result.returncode}"
            _fail(f"systemd-run failed: {detail}")
    except Exception:
        shutil.rmtree(job_dir, ignore_errors=False)
        raise
    return job.id


def _list_jobs() -> list[JobStatus]:
    root = _state_root()
    if not root.is_dir():
        return []
    return [
        _status(_read_job(path.name))
        for path in sorted(root.iterdir())
        if path.is_dir() and JOB_ID_RE.fullmatch(path.name)
    ]


def _cancel(job: Job) -> JobStatus:
    current = _status(job)
    if current.state == "cancelled":
        return current
    if current.state != "running":
        _fail(f"job is already {current.state}: {job.id}")
    systemctl = _command("systemctl")
    result = _run([systemctl, "--user", "stop", job.unit])
    _require_success(result, f"cancel {job.id}")
    _atomic_write_text(_job_dir(job.id) / "cancelled", _iso_now() + "\n")
    return _status(job)


def _remove(job: Job) -> None:
    current = _status(job)
    if current.state == "running":
        _fail(f"job is still running: {job.id}")
    if current.load_state != "not-found":
        systemctl = _command("systemctl")
        stop_result = _run([systemctl, "--user", "stop", job.unit])
        _require_success(stop_result, f"remove {job.id}")
        remaining = _unit_properties(job.unit)
        if remaining.get("LoadState") != "not-found":
            reset_result = _run([systemctl, "--user", "reset-failed", job.unit])
            _require_success(reset_result, f"remove {job.id}")
    shutil.rmtree(_job_dir(job.id))


def _wait(job: Job) -> int:
    while True:
        status = _status(job)
        if status.state in TERMINAL_STATES:
            return status.exit_code if status.exit_code is not None else 1
        time.sleep(0.25)


def _print_status(status: JobStatus) -> None:
    exit_code = "-" if status.exit_code is None else str(status.exit_code)
    result = status.result or "-"
    print(f"id={status.id}")
    print(f"state={status.state}")
    print(f"unit={status.unit}")
    print(f"result={result}")
    print(f"exit_code={exit_code}")
    print(f"created_at={status.created_at}")
    print(f"cwd={status.cwd}")


def _dispatch_list(rest: list[str]) -> int:
    if rest:
        _fail("list takes no arguments")
    for status in _list_jobs():
        exit_code = "-" if status.exit_code is None else str(status.exit_code)
        print(status.id, status.state, exit_code, status.created_at, status.unit)
    return 0


def _dispatch_job(command: str, rest: list[str]) -> int:
    if len(rest) != 1:
        _fail(f"{command} requires exactly one job id")
    job = _read_job(rest[0])
    if command == "status":
        _print_status(_status(job))
        return 0
    if command == "wait":
        return _wait(job)
    if command == "cancel":
        _print_status(_cancel(job))
        return 0
    _remove(job)
    print(f"removed {job.id}")
    return 0


def _dispatch_logs(rest: list[str]) -> NoReturn:
    if not rest:
        _fail("logs requires a job id")
    job = _read_job(rest[0])
    journalctl = _command("journalctl")
    os.execv(journalctl, [journalctl, "--user", "-u", job.unit, *rest[1:]])


def _dispatch(entrypoint: str, args: list[str]) -> int:
    if not args or args[0] in {"-h", "--help", "help"}:
        print(USAGE, end="")
        return 0
    if not Path(entrypoint).is_absolute():
        _fail(f"entrypoint must be absolute: {entrypoint}")
    command = args[0]
    rest = args[1:]
    if command == "start":
        print(_start(entrypoint, rest))
        return 0
    if command == "list":
        return _dispatch_list(rest)
    if command in {"status", "wait", "cancel", "rm"}:
        return _dispatch_job(command, rest)
    if command == "logs":
        return _dispatch_logs(rest)
    _fail(f"unknown command: {command}")


def main(argv: list[str] | None = None) -> int:
    args = list(sys.argv[1:] if argv is None else argv)
    if len(args) < CLI_ENTRYPOINT_ARGS or args[0] != "--entrypoint" or not args[1]:
        print("oc bg: --entrypoint <path> is required", file=sys.stderr)
        return 1
    entrypoint = args[1]
    try:
        return _dispatch(entrypoint, args[2:])
    except OcBackgroundError as exc:
        print(f"oc bg: {exc}", file=sys.stderr)
        return 1
    except KeyboardInterrupt:
        return 130


if __name__ == "__main__":
    raise SystemExit(main())
