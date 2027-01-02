"""Integration tests for oc-status and oc-restart on a real session router."""

from __future__ import annotations

import pytest

from tests.unit.scripts.test_oc_restart import _cli, _start
from tests.unit.scripts.test_oc_router_restart import DB, RouterHarness, _get, harness
from workspace.cli import oc_restart
from workspace.cli.oc_sessions import LEFT_ALONE

__all__ = ["harness"]


def _owner_pid(url: str) -> int:
    return int(_get(f"{url}/__oc/owners")["owners"][0]["pid"])


def test_status_table_lists_the_session(harness: RouterHarness) -> None:
    url = _start(harness)
    pid = harness.owner_pid(url)

    result = _cli(harness, "status")

    assert result.returncode == 0, result.stderr
    row = next(line for line in result.stdout.splitlines() if "ses_one" in line)
    assert row.split()[:5] == ["host", DB, "ses_one", "idle", str(pid)]
    assert "1 sessions, 1 routers" in result.stdout


def test_busy_session_is_listed_with_the_command_that_opens_it(
    harness: RouterHarness,
) -> None:
    url = _start(harness)
    pid = harness.owner_pid(url)
    harness.busy.touch()

    result = _cli(harness, "restart")

    assert result.returncode == LEFT_ALONE, result.stdout + result.stderr
    assert "ses_one: running" in result.stdout
    assert f"oc --db {DB} --session ses_one" in result.stdout
    assert "0 restarted, 1 left alone, 0 failed" in result.stdout
    assert _owner_pid(url) == pid


def test_restart_of_an_unknown_session_fails(harness: RouterHarness) -> None:
    url = _start(harness)
    pid = harness.owner_pid(url)

    result = _cli(harness, "restart", "--session", "ses_other")

    assert result.returncode == 1
    assert "Nothing matches." in result.stdout
    assert _owner_pid(url) == pid


def test_router_and_its_idle_session_restart_together(harness: RouterHarness) -> None:
    url = _start(harness)
    harness.owner_pid(url)
    before = _get(f"{url}/__oc/owners")["routerPid"]

    result = _cli(harness, "restart", "--routers")

    assert result.returncode == 0, result.stdout + result.stderr
    assert f"restarted: router host/{DB} (1 sessions)" in result.stdout
    assert _get(f"{url}/__oc/owners")["routerPid"] != before


@pytest.mark.parametrize("paused", [True, False])
def test_command_waits_until_the_user_pauses_the_session(
    harness: RouterHarness, monkeypatch: pytest.MonkeyPatch, paused: bool
) -> None:
    url = _start(harness)
    pid = harness.owner_pid(url)
    harness.busy.touch()
    questions: list[str] = []

    def answer(question: str) -> str:
        questions.append(question)
        if len(questions) == 1:
            return ""  # checks again while the session is still busy
        assert _owner_pid(url) == pid
        if not paused:
            return "s"
        harness.busy.unlink()
        return ""

    monkeypatch.setattr(oc_restart, "_ask", answer)
    result = _cli(harness, "restart", terminal=True)

    assert result.returncode == (0 if paused else LEFT_ALONE), result.stdout
    assert questions[1:], "the command must ask again while the session is busy"
    assert (_owner_pid(url) != pid) is paused


def test_user_can_decline_the_restart(
    harness: RouterHarness, monkeypatch: pytest.MonkeyPatch
) -> None:
    url = _start(harness)
    pid = harness.owner_pid(url)
    monkeypatch.setattr(oc_restart, "_ask", lambda _question: "n")

    result = _cli(harness, "restart", terminal=True)

    assert result.returncode == LEFT_ALONE
    assert "Nothing was restarted." in result.stdout
    assert _owner_pid(url) == pid


def test_unknown_source_is_an_error(harness: RouterHarness) -> None:
    result = _cli(harness, "status", source="no-such-vm")

    assert result.returncode == 1
    assert "no running VM named no-such-vm" in result.stderr
