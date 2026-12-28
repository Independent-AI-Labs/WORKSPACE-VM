"""Background job management for the oc2 wrapper."""

from __future__ import annotations

import json
import logging
import os
import re
import secrets
import shutil
import signal
import subprocess
import sys
import time
from datetime import UTC, datetime
from pathlib import Path
from typing import NoReturn

JOB_ID_RE = re.compile(r"^[0-9]{8}-[0-9]{6}-[0-9a-f]{6}$")
LOG = logging.getLogger("oc2-bg")
Job = dict[str, str | int | list[str] | None]
TERMINAL_STATES = frozenset({"succeeded", "failed", "cancelled"})
USAGE = """oc2 bg - run an OpenCode 2 task as a supervised background job
Usage:
  oc2 bg start [oc2 options] -- <task...>
  oc2 bg list
  oc2 bg status <id>
  oc2 bg logs <id>
  oc2 bg wait <id>
  oc2 bg cancel <id>
  oc2 bg rm <id>
"""


class Oc2BackgroundError(RuntimeError):
    """Raised when a background job operation fails."""


def _fail(message: str) -> NoReturn:
    raise Oc2BackgroundError(message)


def _oc2_home() -> Path:
    configured = os.environ.get("OC2_HOME")
    if configured:
        return Path(configured)
    return Path.home() / ".opencode2"


def _state_root() -> Path:
    return _oc2_home() / "run" / "bg"


def _now_iso() -> str:
    return datetime.now(UTC).isoformat().replace("+00:00", "Z")


def _atomic_write(path: Path, payload: Job) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temp = path.with_name(f".{path.name}.{os.getpid()}.tmp")
    temp.write_text(json.dumps(payload, sort_keys=True) + "\n", encoding="utf-8")
    os.chmod(temp, 0o600)
    os.replace(temp, path)


def _job_dir(job_id: str) -> Path:
    if not JOB_ID_RE.fullmatch(job_id):
        _fail(f"invalid job id: {job_id}")
    return _state_root() / job_id


def _pid_alive(pid: int) -> bool:
    if pid <= 0:
        return False
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    stat_path = Path(f"/proc/{pid}/stat")
    if stat_path.exists():
        try:
            text = stat_path.read_text(encoding="utf-8")
        except FileNotFoundError:
            # The process ended between the two checks.
            return False
        return text.rsplit(")", 1)[1].split()[0] != "Z"
    return True


def _read_job(job_id: str) -> Job:
    path = _job_dir(job_id) / "job.json"
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError as exc:
        _fail(f"job not found: {job_id}")
        raise AssertionError from exc
    if not isinstance(raw, dict):
        _fail(f"invalid job metadata: {job_id}")
    raw["id"] = job_id
    return raw


def _state(job: Job) -> str:
    stored = job.get("state")
    if isinstance(stored, str) and stored in TERMINAL_STATES:
        return stored
    pid = job.get("pid")
    if isinstance(pid, int) and _pid_alive(pid):
        return "running"
    exit_code = job.get("exit_code")
    if not isinstance(exit_code, int):
        exit_path = job.get("exit_file")
        if isinstance(exit_path, str):
            try:
                exit_code = int(Path(exit_path).read_text(encoding="utf-8").strip())
            except (OSError, ValueError) as exc:
                LOG.warning("no exit code for %s: %s", job.get("id"), exc)
        if isinstance(exit_code, int):
            job["exit_code"] = exit_code
    if isinstance(exit_code, int):
        return "succeeded" if exit_code == 0 else "failed"
    return "failed"


def _refresh(job: Job) -> Job:
    current = _state(job)
    if current in TERMINAL_STATES and job.get("state") != current:
        job["state"] = current
        if not isinstance(job.get("exit_code"), int):
            job["exit_code"] = 0 if current == "succeeded" else 1
        job["finished_at"] = _now_iso()
        payload = {k: v for k, v in job.items() if k != "id"}
        _atomic_write(_job_dir(str(job["id"])) / "job.json", payload)
    return job


def _new_id() -> str:
    stamp = datetime.now(UTC).strftime("%Y%m%d-%H%M%S")
    return f"{stamp}-{secrets.token_hex(3)}"


def _start(args: list[str], entrypoint: str) -> int:
    if "--" not in args:
        _fail("oc2 bg start requires -- before the task arguments")
    index = args.index("--")
    wrapper_args = args[:index]
    task_args = args[index + 1 :]
    if not task_args:
        _fail("oc2 bg start requires a task after --")
    job_id = _new_id()
    job_dir = _job_dir(job_id)
    job_dir.mkdir(parents=True, exist_ok=False, mode=0o700)
    log_path = job_dir / "job.log"
    db = os.environ.get("OPENCODE_DB", "opencode.db")
    for i, item in enumerate(wrapper_args):
        if item == "--db" and i + 1 < len(wrapper_args):
            db = wrapper_args[i + 1]
        if item.startswith("--db="):
            db = item.split("=", 1)[1]
    command = [entrypoint, *wrapper_args, *task_args]
    exit_path = job_dir / "exit-code"
    wrapped = [
        "/bin/bash",
        "-c",
        'set +e; "$@"; status=$?; '
        'printf "%s\\n" "$status" > "$OC2_BG_EXIT_FILE"; exit "$status"',
        "oc2-bg-job",
        *command,
    ]
    env = os.environ.copy()
    env["OC2_BACKGROUND_JOB_ID"] = job_id
    env["OC2_HOME"] = str(_oc2_home())
    env["OC2_BG_EXIT_FILE"] = str(exit_path)
    with open(log_path, "ab") as log_handle:
        child = subprocess.Popen(
            wrapped,
            cwd=os.getcwd(),
            env=env,
            stdin=subprocess.PIPE,
            stdout=log_handle,
            stderr=subprocess.STDOUT,
            start_new_session=True,
            close_fds=True,
        )
    # Nobody can answer a prompt in a background job, so its input ends at once.
    if child.stdin is not None:
        child.stdin.close()
    payload: Job = {
        "id": job_id,
        "pid": child.pid,
        "pgid": child.pid,
        "command": command,
        "cwd": os.getcwd(),
        "db": db,
        "log": str(log_path),
        "state": "running",
        "exit_code": None,
        "started_at": _now_iso(),
        "finished_at": None,
        "exit_file": str(exit_path),
    }
    _atomic_write(job_dir / "job.json", payload)
    print(job_id)
    return 0


def _list() -> int:
    root = _state_root()
    if not root.is_dir():
        return 0
    jobs = []
    for path in sorted(root.glob("*/job.json")):
        try:
            job = _refresh(_read_job(path.parent.name))
        except (OSError, json.JSONDecodeError, Oc2BackgroundError) as exc:
            LOG.warning("skipping %s: %s", path.parent.name, exc)
            continue
        jobs.append(job)
    for job in jobs:
        print(f"{job['id']}\t{_state(job)}\t{job.get('db', '')}\t{job.get('cwd', '')}")
    return 0


def _status(job_id: str) -> int:
    job = _refresh(_read_job(job_id))
    print(json.dumps(job, indent=2, sort_keys=True))
    return 0


def _logs(job_id: str, follow: bool = False) -> int:
    job = _read_job(job_id)
    log_path = Path(str(job.get("log", "")))
    if not log_path.is_file():
        _fail(f"log file missing for job: {job_id}")
    if not follow:
        sys.stdout.write(log_path.read_text(encoding="utf-8", errors="replace"))
        return 0
    position = 0
    while True:
        # Read the state first, so output written just before the end is not lost.
        state = _state(_refresh(_read_job(job_id)))
        with log_path.open("r", encoding="utf-8", errors="replace") as handle:
            handle.seek(position)
            chunk = handle.read()
            position = handle.tell()
        if chunk:
            sys.stdout.write(chunk)
            sys.stdout.flush()
        if state in TERMINAL_STATES:
            return 0 if state == "succeeded" else 1
        time.sleep(0.2)


def _wait(job_id: str) -> int:
    while True:
        job = _refresh(_read_job(job_id))
        state = _state(job)
        if state in TERMINAL_STATES:
            print(state)
            return 0 if state == "succeeded" else 1
        time.sleep(0.2)


def _cancel(job_id: str) -> int:
    job = _refresh(_read_job(job_id))
    if _state(job) in TERMINAL_STATES:
        print(_state(job))
        return 0
    pgid = job.get("pgid")
    if not isinstance(pgid, int):
        _fail(f"job has no process group: {job_id}")
    try:
        os.killpg(pgid, signal.SIGTERM)
    except ProcessLookupError:
        LOG.warning("job %s had already ended", job_id)
    deadline = time.time() + 5
    while time.time() < deadline and _pid_alive(pgid):
        time.sleep(0.1)
    if _pid_alive(pgid):
        try:
            os.killpg(pgid, signal.SIGKILL)
        except ProcessLookupError:
            LOG.warning("job %s ended before SIGKILL", job_id)
    job["state"] = "cancelled"
    job["exit_code"] = 143
    job["finished_at"] = _now_iso()
    payload = {k: v for k, v in job.items() if k != "id"}
    _atomic_write(_job_dir(job_id) / "job.json", payload)
    print(job_id)
    return 0


def _rm(job_id: str) -> int:
    job = _refresh(_read_job(job_id))
    if _state(job) not in TERMINAL_STATES:
        _fail(f"job is still running: {job_id}")
    shutil.rmtree(_job_dir(job_id))
    print(job_id)
    return 0


def _follow(job_id: str) -> int:
    return _logs(job_id, follow=True)


JOB_COMMANDS = {
    ("status",): _status,
    ("logs",): _logs,
    ("logs", "--follow"): _follow,
    ("wait",): _wait,
    ("cancel",): _cancel,
    ("rm",): _rm,
}


def _dispatch(args: list[str], entrypoint: str) -> int:
    command, *rest = args
    if command == "start":
        return _start(rest, entrypoint)
    if command == "list":
        return _list()
    handler = JOB_COMMANDS.get((command, *rest[1:])) if rest else None
    if handler is None:
        _fail(f"unknown or incomplete command: {' '.join(args)}")
    return handler(rest[0])


def main(argv: list[str]) -> int:
    logging.basicConfig(stream=sys.stderr, format="oc2 bg: %(message)s")
    entrypoint = str(Path(sys.argv[0]).resolve())
    args = list(argv)
    while args[:1] == ["--entrypoint"] and args[1:]:
        entrypoint = args[1]
        args = args[2:]
    if not args or args[0] in {"-h", "--help"}:
        print(USAGE)
        return 0
    try:
        return _dispatch(args, entrypoint)
    except Oc2BackgroundError as exc:
        print(f"oc2 bg: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
