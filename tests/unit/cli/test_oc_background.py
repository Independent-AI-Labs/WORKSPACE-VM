"""Unit tests for oc background job state and metadata handling."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from workspace.cli import oc_background as bg

JOB_DIR_MODE = 0o700
JOB_FILE_MODE = 0o600


def test_classify_running_and_terminal_states() -> None:
    assert bg._classify({"LoadState": "loaded", "ActiveState": "active"}, False) == (
        "running",
        None,
    )
    assert bg._classify(
        {
            "LoadState": "loaded",
            "ActiveState": "inactive",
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


def test_read_job_rejects_unknown_id(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("XDG_STATE_HOME", str(tmp_path))

    with pytest.raises(bg.OcBackgroundError, match="invalid job id"):
        bg._read_job("../escape")

    with pytest.raises(bg.OcBackgroundError, match="job not found"):
        bg._read_job("20261219-120000-abcdef")
