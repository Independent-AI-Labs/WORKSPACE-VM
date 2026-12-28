"""Integration tests for oc bg using real transient systemd user units."""

from __future__ import annotations

import json
import os
import shlex
import shutil
import subprocess
import sys
import time
from pathlib import Path

import pytest

WORKSPACE_ROOT = Path(__file__).resolve().parents[2]
OC = WORKSPACE_ROOT / "workspace" / "scripts" / "bin" / "oc"
EXIT_WRITER_FAILURE = 7
EXIT_CANCELLED = 130


def _systemd_available() -> bool:
    if shutil.which("systemd-run") is None or shutil.which("systemctl") is None:
        return False
    try:
        subprocess.run(
            ["systemctl", "--user", "show-environment"],
            check=True,
            capture_output=True,
            text=True,
        )
    except FileNotFoundError:
        return False
    except subprocess.CalledProcessError as exc:
        print(exc.stderr, end="", file=sys.stderr)
        return False
    return True


pytestmark = [
    pytest.mark.integration,
    pytest.mark.skipif(
        not _systemd_available(), reason="systemd user manager is not available"
    ),
]


def _writer_binary(tmp_path: Path, capture: Path, pid_file: Path) -> Path:
    binary = tmp_path / "opencode"
    binary.write_text(
        "#!/bin/bash\n"
        "set -euo pipefail\n"
        f"printf 'arg:%s\\n' \"$@\" >> {shlex.quote(str(capture))}\n"
        'task="${!#}"\n'
        'if [[ "$task" == *sleep* ]]; then\n'
        f"    echo $$ > {shlex.quote(str(pid_file))}\n"
        "    sleep 30\n"
        "    exit 0\n"
        "fi\n"
        'if [[ "$task" == *fail* ]]; then\n'
        '    echo "writer failure" >&2\n'
        "    exit 7\n"
        "fi\n"
        'echo "writer complete:$task"\n',
        encoding="utf-8",
    )
    binary.chmod(0o755)
    return binary


def _env(tmp_path: Path, binary: Path) -> dict[str, str]:
    home = tmp_path / "home"
    config = tmp_path / "xdg-config"
    data = tmp_path / "xdg-data"
    state = tmp_path / "xdg-state"
    for directory in (home, config, data, state):
        directory.mkdir()
    env = os.environ.copy()
    env.update(
        {
            "HOME": str(home),
            "XDG_CONFIG_HOME": str(config),
            "XDG_DATA_HOME": str(data),
            "XDG_STATE_HOME": str(state),
            "OPENCODE_BINARY": str(binary),
        }
    )
    env.pop("OPENCODE_DB", None)
    env.pop("OPENCODE_CONFIG_DIR", None)
    env.pop("OC_BACKGROUND_JOB_ID", None)
    return env


def _bg(
    env: dict[str, str],
    cwd: Path,
    args: list[str],
    timeout: float = 15,
) -> subprocess.CompletedProcess[str]:
    command = [str(OC), "bg", *args]
    try:
        return subprocess.run(
            command,
            cwd=cwd,
            env=env,
            check=True,
            capture_output=True,
            text=True,
            timeout=timeout,
        )
    except subprocess.CalledProcessError as exc:
        return subprocess.CompletedProcess(
            exc.cmd, exc.returncode, exc.stdout, exc.stderr
        )


def _start(env: dict[str, str], cwd: Path, task: str, *options: str) -> str:
    result = _bg(env, cwd, ["start", *options, "--", task])
    assert result.returncode == 0, result.stderr
    return result.stdout.strip()


def _status(env: dict[str, str], cwd: Path, job_id: str) -> dict[str, str]:
    result = _bg(env, cwd, ["status", job_id])
    assert result.returncode == 0, result.stderr
    return dict(
        line.split("=", 1) for line in result.stdout.splitlines() if "=" in line
    )


def _cleanup(env: dict[str, str], cwd: Path, job_id: str) -> None:
    status = _status(env, cwd, job_id)
    if status["state"] == "running":
        _bg(env, cwd, ["cancel", job_id])
    _bg(env, cwd, ["rm", job_id])


def test_start_wait_status_logs_and_rm(tmp_path: Path) -> None:
    capture = tmp_path / "args.txt"
    pid_file = tmp_path / "pid.txt"
    binary = _writer_binary(tmp_path, capture, pid_file)
    env = _env(tmp_path, binary)
    cwd = tmp_path / "work"
    cwd.mkdir()
    task = 'hello "quoted" $HOME; not-a-shell'
    job_id = ""

    try:
        job_id = _start(env, cwd, task, "--agent", "answer")

        wait = _bg(env, cwd, ["wait", job_id])
        status = _status(env, cwd, job_id)
        logs = _bg(env, cwd, ["logs", job_id, "--no-pager", "-n", "50"])
        assert wait.returncode == 0, f"{wait.stderr}\n{status}\n{logs.stdout}"

        assert status["state"] == "succeeded"
        assert status["exit_code"] == "0"
        assert status["cwd"] == str(cwd)

        logs = _bg(env, cwd, ["logs", job_id, "--no-pager", "-n", "50"])
        assert logs.returncode == 0, logs.stderr
        assert f"writer complete:{task}" in logs.stdout

        captured = capture.read_text(encoding="utf-8").splitlines()
        assert f"arg:{task}" in captured
        assert "arg:run" in captured
        assert "arg:--agent" in captured
        assert "arg:answer" in captured
        assert "arg:--dir" in captured
        assert f"arg:{cwd}" in captured

        job_file = (
            Path(env["XDG_STATE_HOME"]) / "workspace-oc" / "jobs" / job_id / "job.json"
        )
        metadata = json.loads(job_file.read_text(encoding="utf-8"))
        assert metadata["unit"] == f"oc-{job_id}.service"
        assert task not in job_file.read_text(encoding="utf-8")

        removed = _bg(env, cwd, ["rm", job_id])
        assert removed.returncode == 0, removed.stderr
        assert not job_file.exists()
        job_id = ""
    finally:
        if job_id:
            _cleanup(env, cwd, job_id)


def test_finished_job_leaves_no_processes_behind(tmp_path: Path) -> None:
    binary = _writer_binary(tmp_path, tmp_path / "args.txt", tmp_path / "pid.txt")
    env = _env(tmp_path, binary)
    env["XDG_RUNTIME_DIR"] = os.environ["XDG_RUNTIME_DIR"]
    cwd = tmp_path / "work"
    cwd.mkdir()
    db = f"job-cleanup-{os.getpid()}.db"
    job_id = _start(env, cwd, "hello", "--db", db)

    try:
        assert _bg(env, cwd, ["wait", job_id]).returncode == 0
        shown = subprocess.check_output(
            [
                *("systemctl", "--user", "show", f"oc-{job_id}.service"),
                *("--property=TasksCurrent", "--property=Slice"),
            ],
            text=True,
        )
        properties = dict(line.split("=", 1) for line in shown.splitlines())
        assert properties["Slice"] == "workspace-jobs.slice"
        assert properties["TasksCurrent"] in {"0", "[not set]"}
    finally:
        _cleanup(env, cwd, job_id)


def test_failure_preserves_exit_code(tmp_path: Path) -> None:
    capture = tmp_path / "args.txt"
    pid_file = tmp_path / "pid.txt"
    binary = _writer_binary(tmp_path, capture, pid_file)
    env = _env(tmp_path, binary)
    cwd = tmp_path / "work"
    cwd.mkdir()
    job_id = ""

    try:
        job_id = _start(env, cwd, "please fail")

        wait = _bg(env, cwd, ["wait", job_id])
        assert wait.returncode == EXIT_WRITER_FAILURE, wait.stderr
        status = _status(env, cwd, job_id)
        assert status["state"] == "failed"
        assert status["exit_code"] == str(EXIT_WRITER_FAILURE)
    finally:
        if job_id:
            _cleanup(env, cwd, job_id)


def test_cancel_kills_the_job_process(tmp_path: Path) -> None:
    capture = tmp_path / "args.txt"
    pid_file = tmp_path / "pid.txt"
    binary = _writer_binary(tmp_path, capture, pid_file)
    env = _env(tmp_path, binary)
    cwd = tmp_path / "work"
    cwd.mkdir()
    job_id = ""

    try:
        job_id = _start(env, cwd, "sleep now")
        deadline = time.monotonic() + 10
        while not pid_file.exists() and time.monotonic() < deadline:
            time.sleep(0.1)
        assert pid_file.exists(), "job process did not start"
        pid = int(pid_file.read_text(encoding="utf-8").strip())

        cancelled = _bg(env, cwd, ["cancel", job_id])
        assert cancelled.returncode == 0, cancelled.stderr
        assert "state=cancelled" in cancelled.stdout

        wait = _bg(env, cwd, ["wait", job_id])
        assert wait.returncode == EXIT_CANCELLED
        with pytest.raises(ProcessLookupError):
            os.kill(pid, 0)
    finally:
        if job_id:
            _cleanup(env, cwd, job_id)


def test_start_rejects_missing_task(tmp_path: Path) -> None:
    binary = _writer_binary(tmp_path, tmp_path / "args.txt", tmp_path / "pid.txt")
    env = _env(tmp_path, binary)
    cwd = tmp_path / "work"
    cwd.mkdir()

    result = _bg(env, cwd, ["start", "--"])

    assert result.returncode != 0
    assert "requires a task after --" in result.stderr
    assert not (Path(env["XDG_STATE_HOME"]) / "workspace-oc" / "jobs").exists()
