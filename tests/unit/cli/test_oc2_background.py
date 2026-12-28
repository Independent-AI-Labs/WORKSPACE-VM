"""Unit tests for oc2 background job state and command handling."""

from __future__ import annotations

import json
import os
import signal
import subprocess
from pathlib import Path

import pytest

from workspace.cli import oc2_background as bg

JOB_ID = "20261228-120000-abcdef"
OTHER_ID = "20261228-120001-abcdef"
FAILED_EXIT = 7
CANCEL_EXIT = 143
JOB_FILE_MODE = 0o600
FAKE_PID = 4242


@pytest.fixture
def home(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    monkeypatch.setenv("OC2_HOME", str(tmp_path / "oc2"))
    monkeypatch.delenv("OPENCODE_DB", raising=False)
    return tmp_path / "oc2"


def _ended_pid() -> int:
    child = subprocess.Popen(["/bin/true"])
    child.wait()
    return child.pid


def _save(home: Path, job_id: str = JOB_ID, **fields: str | int | None) -> Path:
    job_dir = home / "run" / "bg" / job_id
    job_dir.mkdir(parents=True)
    log = job_dir / "job.log"
    log.write_text("line one\n", encoding="utf-8")
    job = {"pid": _ended_pid(), "log": str(log), "state": "running", **fields}
    path = job_dir / "job.json"
    path.write_text(json.dumps(job), encoding="utf-8")
    return path


def _load(path: Path) -> dict[str, str | int | None]:
    loaded: dict[str, str | int | None] = json.loads(path.read_text(encoding="utf-8"))
    return loaded


def test_home_comes_from_the_environment_or_the_user_home(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("OC2_HOME", str(tmp_path / "custom"))
    assert bg._state_root() == tmp_path / "custom" / "run" / "bg"
    monkeypatch.delenv("OC2_HOME")
    monkeypatch.setenv("HOME", str(tmp_path))
    assert bg._state_root() == tmp_path / ".opencode2" / "run" / "bg"


def test_pid_alive(monkeypatch: pytest.MonkeyPatch) -> None:
    assert bg._pid_alive(os.getpid())
    assert not bg._pid_alive(0)
    assert not bg._pid_alive(_ended_pid())

    def denied(_pid: int, _signal: int) -> None:
        raise PermissionError

    monkeypatch.setattr(bg.os, "kill", denied)
    assert bg._pid_alive(FAKE_PID)


def test_ended_child_that_was_not_collected_is_not_alive() -> None:
    child = subprocess.Popen(["/bin/true"])
    os.waitid(os.P_PID, child.pid, os.WEXITED | os.WNOWAIT)
    try:
        assert not bg._pid_alive(child.pid)
    finally:
        child.wait()


@pytest.mark.parametrize(
    ("written", "state", "exit_code"),
    [("0\n", "succeeded", 0), ("7\n", "failed", FAILED_EXIT), ("bad\n", "failed", 1)],
)
def test_status_saves_the_result_of_an_ended_job(
    home: Path,
    capsys: pytest.CaptureFixture[str],
    written: str,
    state: str,
    exit_code: int,
) -> None:
    exit_file = home / "exit-code"
    path = _save(home, exit_file=str(exit_file))
    exit_file.write_text(written, encoding="utf-8")

    assert bg.main(["status", JOB_ID]) == 0

    shown = json.loads(capsys.readouterr().out)
    assert (shown["id"], shown["state"], shown["exit_code"]) == (
        JOB_ID,
        state,
        exit_code,
    )
    saved = _load(path)
    assert (saved["state"], saved["exit_code"]) == (state, exit_code)
    assert saved["finished_at"]
    assert path.stat().st_mode & 0o777 == JOB_FILE_MODE


def test_job_without_an_exit_file_has_failed(home: Path) -> None:
    path = _save(home)
    assert bg.main(["wait", JOB_ID]) == 1
    assert _load(path)["state"] == "failed"


def test_list_skips_broken_jobs(
    home: Path, capsys: pytest.CaptureFixture[str], caplog: pytest.LogCaptureFixture
) -> None:
    assert bg.main(["list"]) == 0
    assert capsys.readouterr().out == ""

    _save(home, state="succeeded", db="one.db", cwd="/work")
    _save(home, OTHER_ID).write_text("{", encoding="utf-8")

    assert bg.main(["list"]) == 0
    assert capsys.readouterr().out == f"{JOB_ID}\tsucceeded\tone.db\t/work\n"
    assert f"skipping {OTHER_ID}" in caplog.text


def test_logs(home: Path, capsys: pytest.CaptureFixture[str]) -> None:
    path = _save(home, state="failed")
    assert bg.main(["logs", JOB_ID]) == 0
    assert capsys.readouterr().out == "line one\n"
    assert bg.main(["logs", JOB_ID, "--follow"]) == 1
    assert capsys.readouterr().out == "line one\n"

    (path.parent / "job.log").unlink()
    assert bg.main(["logs", JOB_ID]) == 1
    assert "log file missing" in capsys.readouterr().err


def test_start_records_the_job(
    home: Path,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    started: list[tuple[list[str], dict[str, str]]] = []

    class Child:
        pid = FAKE_PID
        stdin = None

        def __init__(self, command: list[str], **options: dict[str, str]) -> None:
            started.append((command, options["env"]))

    monkeypatch.setattr(bg.subprocess, "Popen", Child)
    monkeypatch.chdir(tmp_path)
    entry = ["--entrypoint", "/opt/oc2"]

    for options, db in (
        ([], "opencode.db"),
        (["--db", "a.db"], "a.db"),
        (["--db=b.db"], "b.db"),
    ):
        assert bg.main([*entry, "start", *options, "--", "task one"]) == 0
        job_id = capsys.readouterr().out.strip()
        command, env = started.pop()
        assert command[-len(options) - 2 :] == ["/opt/oc2", *options, "task one"]
        assert env["OC2_BACKGROUND_JOB_ID"] == job_id
        assert env["OC2_HOME"] == str(home)
        job = _load(home / "run" / "bg" / job_id / "job.json")
        assert (job["pid"], job["db"], job["cwd"]) == (FAKE_PID, db, str(tmp_path))
        assert job["state"] == "running"


def test_cancel_kills_a_job_that_ignores_sigterm(
    home: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    path = _save(home, pid=os.getpid(), pgid=FAKE_PID)
    sent: list[tuple[int, int]] = []
    clock = iter(range(0, 100, 3))
    monkeypatch.setattr(bg.os, "killpg", lambda pgid, sig: sent.append((pgid, sig)))
    monkeypatch.setattr(bg, "_pid_alive", lambda _pid: True)
    monkeypatch.setattr(bg.time, "time", lambda: next(clock))
    monkeypatch.setattr(bg.time, "sleep", lambda _seconds: None)

    assert bg.main(["cancel", JOB_ID]) == 0

    assert sent == [(FAKE_PID, signal.SIGTERM), (FAKE_PID, signal.SIGKILL)]
    saved = _load(path)
    assert (saved["state"], saved["exit_code"]) == ("cancelled", CANCEL_EXIT)
    capsys.readouterr()
    assert bg.main(["cancel", JOB_ID]) == 0
    assert capsys.readouterr().out == "cancelled\n"


def test_cancel_accepts_a_job_that_ends_first(
    home: Path, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    path = _save(home, pid=os.getpid(), pgid=_ended_pid())

    assert bg.main(["cancel", JOB_ID]) == 0

    assert "had already ended" in caplog.text
    assert _load(path)["state"] == "cancelled"


def test_running_job_cannot_be_removed_or_cancelled_without_a_group(
    home: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    path = _save(home, pid=os.getpid())
    assert bg.main(["rm", JOB_ID]) == 1
    assert "job is still running" in capsys.readouterr().err
    assert bg.main(["cancel", JOB_ID]) == 1
    assert "no process group" in capsys.readouterr().err
    assert path.exists()


def test_ended_job_can_be_removed(home: Path) -> None:
    path = _save(home, state="succeeded")
    assert bg.main(["rm", JOB_ID]) == 0
    assert not path.parent.exists()


@pytest.mark.parametrize(
    ("args", "message"),
    [
        (["start", "task"], "requires -- before the task"),
        (["start", "--"], "requires a task after --"),
        (["status"], "unknown or incomplete command: status"),
        (["other", JOB_ID], "unknown or incomplete command"),
        (["status", "../escape"], "invalid job id"),
        (["status", JOB_ID], "job not found"),
    ],
)
@pytest.mark.usefixtures("home")
def test_bad_calls_are_errors(
    capsys: pytest.CaptureFixture[str], args: list[str], message: str
) -> None:
    assert bg.main(args) == 1
    assert message in capsys.readouterr().err


def test_metadata_must_be_an_object(
    home: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    _save(home).write_text("[]", encoding="utf-8")
    assert bg.main(["status", JOB_ID]) == 1
    assert "invalid job metadata" in capsys.readouterr().err


def test_help(capsys: pytest.CaptureFixture[str]) -> None:
    for args in ([], ["--help"]):
        assert bg.main(args) == 0
        assert "oc2 bg start" in capsys.readouterr().out
