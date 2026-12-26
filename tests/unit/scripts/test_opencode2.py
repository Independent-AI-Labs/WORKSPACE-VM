"""Tests for the OpenCode 2.x wrapper, sharding, isolation, and background jobs."""

from __future__ import annotations

import hashlib
import os
import stat
import subprocess
from pathlib import Path

from workspace.cli.process import run_result

ROOT = Path(__file__).resolve().parents[3]
OC2 = ROOT / "workspace" / "scripts" / "bin" / "oc2"
USAGE_ERROR = 2
OWNER_ONLY = 0o700


def _fake_binary(tmp_path: Path, body: str | None = None) -> Path:
    fake = tmp_path / "fake-opencode2"
    if body is None:
        body = (
            "#!/bin/bash\n"
            'printf "ARGS=%s\\n" "$*"\n'
            'printf "DB=%s\\n" "${OPENCODE_DB:-UNSET}"\n'
            'printf "CONFIG=%s\\n" "${OPENCODE_CONFIG_DIR:-UNSET}"\n'
            'printf "PASSWORD=%s\\n" "${OPENCODE_PASSWORD:-UNSET}"\n'
        )
    fake.write_text(body, encoding="utf-8")
    fake.chmod(fake.stat().st_mode | stat.S_IXUSR)
    return fake


def _env(tmp_path: Path, fake: Path) -> dict[str, str]:
    env = os.environ.copy()
    for key in ("OPENCODE_DB", "OPENCODE_CONFIG_DIR", "OPENCODE_PASSWORD"):
        env.pop(key, None)
    env["OC2_HOME"] = str(tmp_path / "oc2home")
    env["OC2_BINARY"] = str(fake)
    env["HOME"] = str(tmp_path / "home")
    return env


def _git_repo(tmp_path: Path, name: str) -> Path:
    repo = tmp_path / name
    repo.mkdir()
    subprocess.check_output(["git", "init"], cwd=repo, stderr=subprocess.STDOUT)
    return repo


def _run(
    tmp_path: Path, fake: Path, cwd: Path, *args: str
) -> subprocess.CompletedProcess[str]:
    return run_result(
        [str(OC2), *args],
        cwd=cwd,
        env=_env(tmp_path, fake),
        text=True,
        capture_output=True,
    )


def test_version_delegates_to_v2_binary(tmp_path: Path) -> None:
    fake = _fake_binary(tmp_path)
    result = _run(tmp_path, fake, tmp_path, "--version")
    assert result.returncode == 0
    assert "ARGS=--version" in result.stdout


def test_isolation_env_uses_oc2_home(tmp_path: Path) -> None:
    fake = _fake_binary(tmp_path)
    repo = _git_repo(tmp_path, "repo")
    result = _run(tmp_path, fake, repo, "--", "debug", "paths")
    assert result.returncode == 0, result.stderr
    home = tmp_path / "oc2home"
    assert f"CONFIG={home}/config/opencode" in result.stdout
    assert "PASSWORD=UNSET" not in result.stdout
    assert (home / "config" / "opencode" / "opencode.jsonc").exists()
    assert stat.S_IMODE(os.stat(home).st_mode) == OWNER_ONLY


def test_shard_is_derived_from_git_root(tmp_path: Path) -> None:
    fake = _fake_binary(tmp_path)
    repo = _git_repo(tmp_path, "repo-a")
    digest = hashlib.sha256(str(repo.resolve()).encode()).hexdigest()[:16]
    result = _run(tmp_path, fake, repo, "--", "debug", "paths")
    assert result.returncode == 0, result.stderr
    assert f"DB=shard-{digest}.db" in result.stdout
    registry = tmp_path / "oc2home" / "data" / "opencode" / "shards.tsv"
    assert f"{digest}\t{repo.resolve()}" in registry.read_text(encoding="utf-8")


def test_db_flag_overrides_shard(tmp_path: Path) -> None:
    fake = _fake_binary(tmp_path)
    repo = _git_repo(tmp_path, "repo")
    result = _run(tmp_path, fake, repo, "--db", "custom.db", "--", "debug", "paths")
    assert result.returncode == 0, result.stderr
    assert "DB=custom.db" in result.stdout


def test_db_flag_rejects_escape_from_oc2_root(tmp_path: Path) -> None:
    fake = _fake_binary(tmp_path)
    repo = _git_repo(tmp_path, "repo")
    result = _run(tmp_path, fake, repo, "--db", "../../escape.db", "--", "debug")
    assert result.returncode == USAGE_ERROR
    assert "inside the OC2 data root" in result.stderr


def test_mono_and_db_are_mutually_exclusive(tmp_path: Path) -> None:
    fake = _fake_binary(tmp_path)
    repo = _git_repo(tmp_path, "repo")
    result = _run(tmp_path, fake, repo, "--mono", "--db", "x.db", "--", "debug")
    assert result.returncode == USAGE_ERROR
    assert "mutually exclusive" in result.stderr


def test_mono_unsets_database(tmp_path: Path) -> None:
    fake = _fake_binary(tmp_path)
    repo = _git_repo(tmp_path, "repo")
    result = _run(tmp_path, fake, repo, "--mono", "--", "debug", "paths")
    assert result.returncode == 0, result.stderr
    assert "DB=UNSET" in result.stdout


def test_help_lists_bg_and_moderation_flags(tmp_path: Path) -> None:
    fake = _fake_binary(tmp_path)
    result = _run(tmp_path, fake, tmp_path, "--help")
    assert result.returncode == 0
    assert "--run-mod-force" in result.stdout
    assert "bg <command>" in result.stdout


def test_background_job_runs_and_completes(tmp_path: Path) -> None:
    fake = _fake_binary(tmp_path)
    repo = _git_repo(tmp_path, "repo")
    started = _run(tmp_path, fake, repo, "bg", "start", "--", "debug", "paths")
    assert started.returncode == 0, started.stderr
    job_id = started.stdout.strip().splitlines()[-1]
    waited = _run(tmp_path, fake, repo, "bg", "wait", job_id)
    assert waited.returncode == 0, waited.stderr
    logs = _run(tmp_path, fake, repo, "bg", "logs", job_id)
    assert logs.returncode == 0
    assert "ARGS=debug paths" in logs.stdout
    assert "DB=shard-" in logs.stdout
    followed = _run(tmp_path, fake, repo, "bg", "logs", job_id, "--follow")
    assert followed.returncode == 0
    assert "ARGS=debug paths" in followed.stdout
    listed = _run(tmp_path, fake, repo, "bg", "list")
    assert job_id in listed.stdout
    removed = _run(tmp_path, fake, repo, "bg", "rm", job_id)
    assert removed.returncode == 0


def test_background_job_cancel_marks_cancelled(tmp_path: Path) -> None:
    fake = _fake_binary(tmp_path, "#!/bin/bash\nsleep 30\n")
    repo = _git_repo(tmp_path, "repo")
    started = _run(tmp_path, fake, repo, "bg", "start", "--", "run", "long")
    assert started.returncode == 0, started.stderr
    job_id = started.stdout.strip().splitlines()[-1]
    cancelled = _run(tmp_path, fake, repo, "bg", "cancel", job_id)
    assert cancelled.returncode == 0, cancelled.stderr
    status = _run(tmp_path, fake, repo, "bg", "status", job_id)
    assert "cancelled" in status.stdout
