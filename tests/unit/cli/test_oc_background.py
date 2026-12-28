"""Unit tests for oc background job state and command handling."""

from __future__ import annotations

import json
import os
import textwrap
from pathlib import Path

import pytest

from workspace.cli import oc_background as bg

JOB_DIR_MODE = 0o700
JOB_FILE_MODE = 0o600
FAILURE_EXIT = 3
SCRIPT_FAILURE_EXIT = 4
FAILED_EXIT = 7
CANCEL_EXIT = 130


def _script(path: Path, text: str) -> None:
    path.write_text(textwrap.dedent(text).lstrip(), encoding="utf-8")
    path.chmod(0o755)


def _fake_systemd(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> dict[str, Path]:
    bin_dir = tmp_path / "bin"
    state_dir = tmp_path / "systemd-state"
    state_home = tmp_path / "xdg-state"
    for directory in (bin_dir, state_dir, state_home):
        directory.mkdir()
    _script(
        bin_dir / "systemd-run",
        """
        #!/bin/bash
        set -euo pipefail
        printf '%s\\n' "$@" > "$FAKE_SYSTEMD_DIR/args"
        unit=""
        for arg in "$@"; do
            if [[ "$arg" == --unit=* ]]; then
                unit="${arg#--unit=}"
            fi
        done
        printf '%s\\n' "$unit" > "$FAKE_SYSTEMD_DIR/unit"
        printf 'running\\n' > "$FAKE_SYSTEMD_DIR/state"
        """,
    )
    _script(
        bin_dir / "systemctl",
        """
        #!/bin/bash
        set -euo pipefail
        action="$2"
        if [[ "$3" == workspace-jobs.slice ]]; then
            if [[ ! -e "$FAKE_SYSTEMD_DIR/no-slice" ]]; then
                printf '/units/workspace-jobs.slice\\n'
            fi
            exit 0
        fi
        state="$(cat "$FAKE_SYSTEMD_DIR/state")"
        emit() {
            printf 'LoadState=%s\\n' "$1"
            printf 'ActiveState=%s\\n' "$2"
            printf 'SubState=%s\\n' "$3"
            printf 'Result=%s\\n' "$4"
            printf 'ExecMainStatus=%s\\n' "$5"
        }
        case "$action" in
            show)
                case "$state" in
                    not-found)
                        emit not-found inactive dead success 0
                        ;;
                    running)
                        emit loaded active running success 0
                        ;;
                    success)
                        emit loaded active exited success 0
                        ;;
                    failed)
                        emit loaded failed failed exit-code 7
                        ;;
                    cancelled)
                        emit loaded inactive dead success 0
                        ;;
                    *)
                        exit 4
                        ;;
                esac
                ;;
            stop)
                printf 'cancelled\\n' > "$FAKE_SYSTEMD_DIR/state"
                ;;
            reset-failed)
                printf 'not-found\\n' > "$FAKE_SYSTEMD_DIR/state"
                ;;
            *)
                exit 2
                ;;
        esac
        """,
    )
    _script(
        bin_dir / "journalctl",
        """
        #!/bin/bash
        set -euo pipefail
        printf 'journal:%s\\n' "$*"
        """,
    )
    entrypoint = tmp_path / "oc"
    _script(
        entrypoint,
        """
        #!/bin/bash
        set -euo pipefail
        printf 'entrypoint\\n'
        """,
    )
    monkeypatch.setenv("PATH", f"{bin_dir}:{os.environ['PATH']}")
    monkeypatch.setenv("FAKE_SYSTEMD_DIR", str(state_dir))
    monkeypatch.setenv("XDG_STATE_HOME", str(state_home))
    monkeypatch.setenv("OC_BG_TIMEOUT_SEC", "30")
    return {
        "bin": bin_dir,
        "state": state_dir,
        "state_home": state_home,
        "entrypoint": entrypoint,
    }


def _capsys_text(capsys: pytest.CaptureFixture[str]) -> tuple[str, str]:
    captured = capsys.readouterr()
    return captured.out, captured.err


def test_classify_running_and_terminal_states() -> None:
    assert bg._classify({"LoadState": "loaded", "ActiveState": "active"}, False) == (
        "running",
        None,
    )
    assert bg._classify(
        {
            "LoadState": "loaded",
            "ActiveState": "active",
            "SubState": "exited",
            "Result": "success",
            "ExecMainStatus": "0",
        },
        False,
    ) == ("succeeded", 0)
    assert bg._classify(
        {
            "LoadState": "loaded",
            "ActiveState": "failed",
            "Result": "exit-code",
            "ExecMainStatus": "7",
        },
        False,
    ) == ("failed", 7)
    assert bg._classify(
        {
            "LoadState": "loaded",
            "ActiveState": "inactive",
            "Result": "timeout",
            "ExecMainStatus": "0",
        },
        False,
    ) == ("failed", 124)
    assert bg._classify(
        {"LoadState": "not-found", "ActiveState": "inactive"}, False
    ) == ("interrupted", 1)
    assert bg._classify(
        {
            "LoadState": "loaded",
            "ActiveState": "inactive",
            "Result": "success",
            "ExecMainStatus": "0",
        },
        True,
    ) == ("cancelled", 130)


def test_write_and_read_job_round_trip(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("XDG_STATE_HOME", str(tmp_path))
    job = bg.Job(
        id="20261219-120000-abcdef",
        unit="oc-20261219-120000-abcdef.service",
        entrypoint="/tmp/oc",
        cwd="/tmp/work",
        created_at="2026-12-19T12:00:00Z",
    )
    bg._create_job_dir(job.id)
    bg._write_job(job)

    loaded = bg._read_job(job.id)

    assert loaded == job
    job_dir = tmp_path / "workspace-oc" / "jobs" / job.id
    assert job_dir.stat().st_mode & 0o777 == JOB_DIR_MODE
    assert (job_dir / "job.json").stat().st_mode & 0o777 == JOB_FILE_MODE
    assert "task" not in json.loads((job_dir / "job.json").read_text())


def test_read_job_rejects_bad_ids_and_metadata(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("XDG_STATE_HOME", str(tmp_path))

    with pytest.raises(bg.OcBackgroundError, match="invalid job id"):
        bg._read_job("../escape")

    with pytest.raises(bg.OcBackgroundError, match="job not found"):
        bg._read_job("20261219-120000-abcdef")

    job_id = "20261219-120000-abcdee"
    job_dir = tmp_path / "workspace-oc" / "jobs" / job_id
    job_dir.mkdir(parents=True)
    job_file = job_dir / "job.json"
    job_file.write_text("[]")
    with pytest.raises(bg.OcBackgroundError, match="invalid job metadata"):
        bg._read_job(job_id)
    job_file.write_text("{")
    with pytest.raises(json.JSONDecodeError):
        bg._read_job(job_id)
    job_file.write_text(json.dumps({"id": job_id}))
    with pytest.raises(bg.OcBackgroundError, match="invalid job metadata field"):
        bg._read_job(job_id)
    job_file.write_text(
        json.dumps(
            {
                "id": job_id,
                "unit": f"oc-{job_id}.service",
                "entrypoint": "/tmp/oc",
                "cwd": "/tmp",
                "created_at": "2026-12-19T12:00:00Z",
            }
        )
    )
    assert bg._read_job(job_id).id == job_id


def test_cli_start_status_list_cancel_wait_rm(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    paths = _fake_systemd(tmp_path, monkeypatch)
    entrypoint = str(paths["entrypoint"])

    code = bg.main(
        [
            "--entrypoint",
            entrypoint,
            "start",
            "--agent",
            "answer",
            "--",
            "task one",
        ]
    )
    out, err = _capsys_text(capsys)
    assert code == 0, err
    job_id = out.strip()
    job_file = paths["state_home"] / "workspace-oc" / "jobs" / job_id / "job.json"
    assert job_file.is_file()
    args = (paths["state"] / "args").read_text(encoding="utf-8").splitlines()
    assert "task one" in args
    assert "--agent" in args
    assert "OC_BG_TIMEOUT_SEC" not in " ".join(args)
    assert any(item.startswith("--property=RuntimeMaxSec=30") for item in args)
    assert any(item.startswith("--property=RemainAfterExit=yes") for item in args)

    assert bg.main(["--entrypoint", entrypoint, "status", job_id]) == 0
    out, _ = _capsys_text(capsys)
    assert "state=running" in out

    (paths["state"] / "state").write_text("success\n", encoding="utf-8")
    assert bg.main(["--entrypoint", entrypoint, "status", job_id]) == 0
    out, _ = _capsys_text(capsys)
    assert "state=succeeded" in out
    assert "exit_code=0" in out

    assert bg.main(["--entrypoint", entrypoint, "list"]) == 0
    out, _ = _capsys_text(capsys)
    assert f"{job_id} succeeded 0" in out

    (paths["state"] / "state").write_text("running\n", encoding="utf-8")
    assert bg.main(["--entrypoint", entrypoint, "cancel", job_id]) == 0
    out, _ = _capsys_text(capsys)
    assert "state=cancelled" in out
    assert bg.main(["--entrypoint", entrypoint, "wait", job_id]) == CANCEL_EXIT

    assert bg.main(["--entrypoint", entrypoint, "rm", job_id]) == 0
    _capsys_text(capsys)
    assert not job_file.exists()
    assert (paths["state"] / "state").read_text(encoding="utf-8").strip() == "not-found"


def test_cli_failure_state_and_remove(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    paths = _fake_systemd(tmp_path, monkeypatch)
    entrypoint = str(paths["entrypoint"])
    assert bg.main(["--entrypoint", entrypoint, "start", "--", "fail"]) == 0
    job_id = _capsys_text(capsys)[0].strip()
    (paths["state"] / "state").write_text("failed\n", encoding="utf-8")

    assert bg.main(["--entrypoint", entrypoint, "wait", job_id]) == FAILED_EXIT
    assert bg.main(["--entrypoint", entrypoint, "status", job_id]) == 0
    out, _ = _capsys_text(capsys)
    assert "state=failed" in out
    assert "exit_code=7" in out
    assert bg.main(["--entrypoint", entrypoint, "rm", job_id]) == 0
    _capsys_text(capsys)


def test_cli_logs_dispatches_to_journalctl(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    paths = _fake_systemd(tmp_path, monkeypatch)
    entrypoint = str(paths["entrypoint"])
    assert bg.main(["--entrypoint", entrypoint, "start", "--", "log"]) == 0
    job_id = _capsys_text(capsys)[0].strip()
    calls: list[tuple[str, list[str]]] = []

    def fake_execv(path: str, args: list[str]) -> None:
        calls.append((path, args))
        raise SystemExit(0)

    monkeypatch.setattr(bg.os, "execv", fake_execv)
    with pytest.raises(SystemExit):
        bg.main(["--entrypoint", entrypoint, "logs", job_id, "-f"])
    assert calls[0][0].endswith("/journalctl")
    assert calls[0][1][-2:] == [f"oc-{job_id}.service", "-f"]


def test_cli_validation_errors(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    paths = _fake_systemd(tmp_path, monkeypatch)
    entrypoint = str(paths["entrypoint"])

    cases = [
        (["--entrypoint", entrypoint, "start", "--"], "requires a task after --"),
        (["--entrypoint", entrypoint, "start", "--agent", "answer"], "requires:"),
        (["--entrypoint", entrypoint, "list", "extra"], "list takes no arguments"),
        (["--entrypoint", entrypoint, "status"], "requires exactly one job id"),
        (["--entrypoint", entrypoint, "unknown"], "unknown command"),
        (["--entrypoint", "/missing/oc", "start", "--", "task"], "entrypoint"),
    ]
    for args, expected in cases:
        assert bg.main(args) == 1
        _, err = _capsys_text(capsys)
        assert expected in err

    monkeypatch.setenv("OC_BG_TIMEOUT_SEC", "bad")
    assert bg.main(["--entrypoint", entrypoint, "start", "--", "task"]) == 1
    _, err = _capsys_text(capsys)
    assert "invalid OC_BG_TIMEOUT_SEC" in err
    monkeypatch.setenv("OC_BG_TIMEOUT_SEC", "30")

    assert bg.main([]) == 1
    _, err = _capsys_text(capsys)
    assert "--entrypoint <path> is required" in err
    assert bg.main(["--entrypoint", entrypoint, "--help"]) == 0
    out, _ = _capsys_text(capsys)
    assert "oc bg - run an opencode agent task" in out


def test_cli_rejects_running_rm_and_finished_cancel(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    paths = _fake_systemd(tmp_path, monkeypatch)
    entrypoint = str(paths["entrypoint"])
    assert bg.main(["--entrypoint", entrypoint, "start", "--", "task"]) == 0
    job_id = _capsys_text(capsys)[0].strip()

    assert bg.main(["--entrypoint", entrypoint, "rm", job_id]) == 1
    _, err = _capsys_text(capsys)
    assert "job is still running" in err

    (paths["state"] / "state").write_text("success\n", encoding="utf-8")
    assert bg.main(["--entrypoint", entrypoint, "cancel", job_id]) == 1
    _, err = _capsys_text(capsys)
    assert "job is already succeeded" in err


def test_start_cleans_up_when_systemd_run_fails(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    paths = _fake_systemd(tmp_path, monkeypatch)
    _script(
        paths["bin"] / "systemd-run",
        f"""
        #!/bin/bash
        set -euo pipefail
        printf 'boom\\n' >&2
        exit {FAILURE_EXIT}
        """,
    )
    code = bg.main(["--entrypoint", str(paths["entrypoint"]), "start", "--", "task"])
    assert code == 1
    _, err = _capsys_text(capsys)
    assert "systemd-run failed" in err
    jobs = paths["state_home"] / "workspace-oc" / "jobs"
    assert list(jobs.iterdir()) == []


def test_start_needs_the_memory_capped_slice(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    paths = _fake_systemd(tmp_path, monkeypatch)
    start = ["--entrypoint", str(paths["entrypoint"]), "start", "--", "task"]
    missing = paths["state"] / "no-slice"
    missing.touch()

    assert bg.main(start) == 1
    assert "make install-jobs-slice" in _capsys_text(capsys)[1]
    assert not (paths["state"] / "args").exists()

    missing.unlink()
    assert bg.main(start) == 0
    args = (paths["state"] / "args").read_text(encoding="utf-8").splitlines()
    assert "--slice=workspace-jobs.slice" in args


def test_missing_command_and_nonzero_without_output(tmp_path: Path) -> None:
    with pytest.raises(bg.OcBackgroundError, match="not found on PATH"):
        bg._command("definitely-not-a-real-command")
    script = tmp_path / "oc-bg-empty-failure"
    _script(
        script,
        """
        #!/bin/bash
        exit 4
        """,
    )
    result = bg._run([str(script)])
    assert result.returncode == SCRIPT_FAILURE_EXIT
    with pytest.raises(bg.OcBackgroundError, match=f"exit {SCRIPT_FAILURE_EXIT}"):
        bg._require_success(result, "test action")
