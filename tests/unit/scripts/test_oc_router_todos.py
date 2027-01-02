"""Tests for the elapsed times of todos, saved through a real session router."""

from __future__ import annotations

import json
import sqlite3
import urllib.error
import urllib.request
from contextlib import closing
from http import HTTPStatus
from pathlib import Path
from typing import Any

import pytest

from tests.unit.scripts.test_oc_router_races import _ensure
from tests.unit.scripts.test_oc_router_restart import DB, RouterHarness, _get, harness

__all__ = ["harness"]

FIXTURES = Path(__file__).parent / "fixtures"

OLD = "\u23f30m \u22c4 Task"
NEW = "\u23f31m \u22c4 Task"
QUERY = "session=ses_one&directory=/tmp"


def _sql(name: str) -> str:
    return (FIXTURES / name).read_text(encoding="utf-8")


@pytest.fixture
def database(harness: RouterHarness, tmp_path: Path) -> Path:
    harness.env["XDG_DATA_HOME"] = str(tmp_path / "data")
    file = tmp_path / "data" / "opencode" / DB
    file.parent.mkdir(parents=True)
    with closing(sqlite3.connect(file)) as connection, connection:
        connection.execute(_sql("todo_schema.sql"))
        connection.execute(_sql("todo_insert.sql"), {"content": OLD})
    return file


def _content(file: Path) -> str:
    with closing(sqlite3.connect(file)) as connection:
        return str(connection.execute(_sql("todo_content.sql")).fetchone()[0])


def _save(url: str, before: str, after: str) -> dict[str, Any]:
    body = {"changes": [{"position": 0, "before": before, "after": after}]}
    request = urllib.request.Request(
        f"{url}/__oc/todo-times?{QUERY}", json.dumps(body).encode(), method="POST"
    )
    with urllib.request.urlopen(request, timeout=20) as response:
        return json.loads(response.read())


def test_new_time_is_saved_and_sent_to_clients(
    harness: RouterHarness, database: Path
) -> None:
    url = _ensure(harness)
    with urllib.request.urlopen(f"{url}/global/event", timeout=20) as events:
        assert _save(url, OLD, NEW) == {"saved": 1}
        line = next(line for line in events if b"todo.updated" in line)

    event = json.loads(line.removeprefix(b"data: "))
    todo = {"content": NEW, "status": "in_progress", "priority": "high"}
    assert event["directory"] == "/tmp"
    assert event["payload"]["properties"] == {"sessionID": "ses_one", "todos": [todo]}
    assert _content(database) == NEW


def test_newer_list_of_the_agent_wins(harness: RouterHarness, database: Path) -> None:
    url = _ensure(harness)

    assert _save(url, "\u23f34m \u22c4 Task", "\u23f35m \u22c4 Task") == {"saved": 0}

    assert _content(database) == OLD


@pytest.mark.parametrize("after", ["\u23f31m \u22c4 Other task", "Task"])
def test_only_the_time_can_change(
    harness: RouterHarness, database: Path, after: str
) -> None:
    url = _ensure(harness)

    with pytest.raises(urllib.error.HTTPError) as failure:
        _save(url, OLD, after)

    assert failure.value.code == HTTPStatus.BAD_REQUEST
    assert _content(database) == OLD


def test_only_the_server_of_a_session_gets_the_router_link(
    harness: RouterHarness,
) -> None:
    harness.env["OC_ROUTER_SESSION"] = "ses_inherited"
    url = _ensure(harness)
    harness.owner_pid(url)
    info = _get(f"{url}/__oc/owners")

    def session(pid: int) -> list[bytes]:
        variables = Path(f"/proc/{pid}/environ").read_bytes().split(b"\0")
        return [item for item in variables if item.startswith(b"OC_ROUTER_SESSION=")]

    assert session(info["owners"][0]["pid"]) == [b"OC_ROUTER_SESSION=ses_one"]
    assert session(info["controlPid"]) == []
