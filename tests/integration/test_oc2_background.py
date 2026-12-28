"""Integration tests for oc2 bg with real job processes."""

from __future__ import annotations

import json
import os
import time
from pathlib import Path

import pytest

from workspace.cli import oc2_background as bg

pytestmark = pytest.mark.integration

FAILED_EXIT = 7
CANCEL_EXIT = 143

# Prints its arguments and input, then acts on the last argument.
ENTRYPOINT = """#!/bin/bash
printf 'arg:%s\\n' "$@"
printf 'input:%s\\n' "$(cat)"
case "${!#}" in
    fail) exit 7 ;;
    sleep) echo $$ > "$OC2_HOME/pid"; sleep 30 ;;
    slow) sleep 1; echo late ;;
esac
"""


@pytest.fixture
def entrypoint(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> str:
    monkeypatch.setenv("OC2_HOME", str(tmp_path / "oc2"))
    monkeypatch.delenv("OPENCODE_DB", raising=False)
    monkeypatch.chdir(tmp_path)
    script = tmp_path / "oc2-entry"
    script.write_text(ENTRYPOINT, encoding="utf-8")
    script.chmod(0o755)
    return str(script)


def _start(
    entrypoint: str, capsys: pytest.CaptureFixture[str], task: str, *options: str
) -> str:
    args = ["--entrypoint", entrypoint, "start", *options, "--", task]
    assert bg.main(args) == 0
    return capsys.readouterr().out.strip()


def _status(capsys: pytest.CaptureFixture[str], job_id: str) -> dict[str, str | int]:
    assert bg.main(["status", job_id]) == 0
    status: dict[str, str | int] = json.loads(capsys.readouterr().out)
    return status


def test_job_runs_to_the_end_and_is_removed(
    entrypoint: str, tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    task = 'hello "quoted" $HOME; not-a-shell'
    job_id = _start(entrypoint, capsys, task, "--db", "job.db")

    assert bg.main(["wait", job_id]) == 0
    assert capsys.readouterr().out == "succeeded\n"

    status = _status(capsys, job_id)
    assert (status["exit_code"], status["db"]) == (0, "job.db")
    assert status["cwd"] == str(tmp_path)
    assert bg.main(["logs", job_id]) == 0
    lines = capsys.readouterr().out.splitlines()
    assert lines == ["arg:--db", "arg:job.db", f"arg:{task}", "input:"]
    assert bg.main(["list"]) == 0
    assert f"{job_id}\tsucceeded\tjob.db" in capsys.readouterr().out

    assert bg.main(["rm", job_id]) == 0
    capsys.readouterr()
    assert bg.main(["status", job_id]) == 1
    assert "job not found" in capsys.readouterr().err


def test_failed_job_keeps_its_exit_code(
    entrypoint: str, capsys: pytest.CaptureFixture[str]
) -> None:
    job_id = _start(entrypoint, capsys, "fail")
    assert bg.main(["wait", job_id]) == 1
    assert capsys.readouterr().out == "failed\n"
    assert _status(capsys, job_id)["exit_code"] == FAILED_EXIT


def test_followed_log_includes_later_output(
    entrypoint: str, capsys: pytest.CaptureFixture[str]
) -> None:
    job_id = _start(entrypoint, capsys, "slow")
    assert bg.main(["logs", job_id, "--follow"]) == 0
    assert capsys.readouterr().out.splitlines() == ["arg:slow", "input:", "late"]


def test_cancel_ends_the_job_processes(
    entrypoint: str, tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    job_id = _start(entrypoint, capsys, "sleep")
    pid_file = tmp_path / "oc2" / "pid"
    deadline = time.monotonic() + 10
    while not (pid_file.exists() and pid_file.read_text(encoding="utf-8").strip()):
        assert time.monotonic() < deadline, "job process did not start"
        time.sleep(0.05)
    pid = int(pid_file.read_text(encoding="utf-8"))
    assert bg.main(["rm", job_id]) == 1
    assert "job is still running" in capsys.readouterr().err

    assert bg.main(["cancel", job_id]) == 0

    capsys.readouterr()
    status = _status(capsys, job_id)
    assert (status["state"], status["exit_code"]) == ("cancelled", CANCEL_EXIT)
    while bg._pid_alive(pid):
        assert time.monotonic() < deadline + 10, "job process is still running"
        time.sleep(0.05)
    assert os.path.isdir(tmp_path / "oc2" / "run" / "bg" / job_id)
