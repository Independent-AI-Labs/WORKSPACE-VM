"""Tests for workspace/scripts/rotate-opencode-shard.sh."""

from __future__ import annotations

import hashlib
import os
import sqlite3
import subprocess
from contextlib import closing
from pathlib import Path

WORKSPACE_ROOT = Path(__file__).resolve().parents[3]
SCRIPT = WORKSPACE_ROOT / "workspace" / "scripts" / "rotate-opencode-shard.sh"
FIXTURES = Path(__file__).resolve().parent / "fixtures"
SQL_DIR = WORKSPACE_ROOT / "workspace" / "sql"
FILE_MODE = 0o600


def _read_sql(path: Path) -> str:
    return path.read_text(encoding="utf-8")


def _make_git_repo(tmp_path: Path):
    repo = tmp_path / "repo"
    repo.mkdir()
    subprocess.check_output(["git", "init"], cwd=repo, stderr=subprocess.STDOUT)
    return repo


def _expected_shard(repo: Path) -> str:
    digest = hashlib.sha256(str(repo).encode()).hexdigest()[:16]
    return f"shard-{digest}.db"


def _seed_shard(data_home: Path, repo: Path):
    shard = _expected_shard(repo)
    db = data_home / "opencode" / shard
    db.parent.mkdir(parents=True, exist_ok=True)
    schema = _read_sql(FIXTURES / "session_schema.sql")
    insert = _read_sql(FIXTURES / "session_insert.sql")
    with closing(sqlite3.connect(db)) as conn, conn:
        conn.execute(schema)
        conn.execute(insert, {"sid": "ses_old"})
    return shard, db


def _run_rotate(
    repo: Path, data_home: Path, backup_dir: Path
) -> subprocess.CompletedProcess[str]:
    env = os.environ.copy()
    env["XDG_DATA_HOME"] = str(data_home)
    command = [
        "bash",
        str(SCRIPT),
        "--repo-root",
        str(repo),
        "--backup-dir",
        str(backup_dir),
    ]
    try:
        return subprocess.run(
            command,
            env=env,
            text=True,
            capture_output=True,
            check=True,
        )
    except subprocess.CalledProcessError as exc:
        return subprocess.CompletedProcess(
            exc.cmd, exc.returncode, exc.stdout, exc.stderr
        )


def test_rotate_backs_up_and_replaces_shard(tmp_path: Path) -> None:
    repo = _make_git_repo(tmp_path)
    data_home = tmp_path / "xdg-data"
    backup_dir = tmp_path / "backup"
    shard, db = _seed_shard(data_home, repo)

    result = _run_rotate(repo, data_home, backup_dir)

    assert result.returncode == 0, result.stderr
    backups = list((backup_dir / "opencode-shards").rglob("*.db"))
    assert len(backups) == 1
    assert backups[0].name.startswith(f"{shard.removesuffix('.db')}-")
    with closing(sqlite3.connect(backups[0])) as conn:
        assert conn.execute(
            _read_sql(FIXTURES / "reconcile_session_ids.sql")
        ).fetchall() == [("ses_old",)]
    assert backups[0].stat().st_mode & 0o777 == FILE_MODE

    assert db.exists()
    session_table_count = _read_sql(SQL_DIR / "oc_session_table_count.sql")
    with closing(sqlite3.connect(db)) as conn:
        assert conn.execute(session_table_count).fetchone() == (0,)
    assert not Path(f"{db}-wal").exists()
    assert not Path(f"{db}-shm").exists()
    assert db.stat().st_mode & 0o777 == FILE_MODE
    assert f"[rotate-shard] backup: {backups[0]}" in result.stderr
    assert f"[rotate-shard] new shard: {db}" in result.stderr


def test_rotate_refuses_open_shard(tmp_path: Path) -> None:
    repo = _make_git_repo(tmp_path)
    data_home = tmp_path / "xdg-data"
    backup_dir = tmp_path / "backup"
    _, db = _seed_shard(data_home, repo)

    with closing(sqlite3.connect(db)) as conn:
        result = _run_rotate(repo, data_home, backup_dir)
        assert result.returncode != 0
        assert "shard is in use" in result.stderr
        assert conn.execute(
            _read_sql(FIXTURES / "reconcile_session_ids.sql")
        ).fetchall() == [("ses_old",)]

    assert not backup_dir.exists()
    assert db.exists()


def test_rotate_requires_existing_shard(tmp_path: Path) -> None:
    repo = _make_git_repo(tmp_path)
    data_home = tmp_path / "xdg-data"
    backup_dir = tmp_path / "backup"

    result = _run_rotate(repo, data_home, backup_dir)

    assert result.returncode != 0
    assert "shard not found" in result.stderr
    assert not backup_dir.exists()
