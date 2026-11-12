"""Read user-authored text from OpenCode SQLite shards."""

from __future__ import annotations

import sqlite3
from pathlib import Path

from pydantic import BaseModel, ConfigDict

from workspace.config_utils import PROJECT_ROOT

DEFAULT_OPENCODE_DIR = Path.home() / ".local" / "share" / "opencode"
REQUIRED_TABLES = frozenset({"message", "part"})
SQL_DIR = PROJECT_ROOT / "workspace" / "sql"


def _load_sql(name: str) -> str:
    """Load one query from the repository SQL tree."""
    return (SQL_DIR / name).read_text(encoding="utf-8")


class TextSample(BaseModel):
    """User text collected from one shard."""

    model_config = ConfigDict(frozen=True)

    texts: tuple[str, ...]
    source: Path


def _table_names(connection: sqlite3.Connection) -> frozenset[str]:
    rows = connection.execute(
        _load_sql("embedding_throughput_table_names.sql")
    ).fetchall()
    return frozenset(str(row[0]) for row in rows)


def discover_shards(root: Path) -> list[Path]:
    """Return every *.db shard under root, newest first."""
    if not root.is_dir():
        message = f"opencode directory not found: {root}"
        raise FileNotFoundError(message)
    shards = [path for path in root.glob("*.db") if path.is_file()]
    if not shards:
        message = f"no *.db shards found under {root}"
        raise FileNotFoundError(message)
    return sorted(shards, key=lambda path: path.stat().st_mtime, reverse=True)


def _load_rows(
    db_path: Path,
    limit: int,
    min_chars: int,
    max_chars: int,
) -> list[str]:
    uri = f"file:{db_path}?mode=ro"
    connection = sqlite3.connect(uri, uri=True, timeout=10.0)
    try:
        if not REQUIRED_TABLES.issubset(_table_names(connection)):
            return []
        rows = connection.execute(
            _load_sql("embedding_throughput_user_texts.sql"),
            (min_chars, max_chars, limit),
        ).fetchall()
    finally:
        connection.close()
    texts: list[str] = []
    for row in rows:
        value = row[0]
        if isinstance(value, str):
            text = value.strip()
            if text:
                texts.append(text)
    return texts


def load_user_texts(
    db_path: Path,
    limit: int = 200,
    min_chars: int = 8,
    max_chars: int = 4000,
) -> TextSample:
    """Extract up to limit short user text parts from one shard."""
    if limit < 1:
        message = f"limit must be positive, got {limit}"
        raise ValueError(message)
    if min_chars < 0 or max_chars < min_chars:
        message = f"invalid char bounds: min={min_chars} max={max_chars}"
        raise ValueError(message)
    texts = _load_rows(db_path, limit, min_chars, max_chars)
    return TextSample(texts=tuple(texts), source=db_path)


def collect_user_texts(
    root: Path,
    limit: int = 200,
    min_chars: int = 8,
    max_chars: int = 4000,
) -> TextSample:
    """Collect user text across shards, newest shard first, until limit."""
    if limit < 1:
        message = f"limit must be positive, got {limit}"
        raise ValueError(message)
    collected: list[str] = []
    sources: list[Path] = []
    for shard in discover_shards(root):
        if len(collected) >= limit:
            break
        sample = load_user_texts(
            shard,
            limit=limit - len(collected),
            min_chars=min_chars,
            max_chars=max_chars,
        )
        if sample.texts:
            collected.extend(sample.texts)
            sources.append(shard)
    if not collected:
        message = f"no user text parts found under {root}"
        raise RuntimeError(message)
    return TextSample(texts=tuple(collected), source=sources[0])
