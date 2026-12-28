"""Server lifecycle tests for the OpenCode session router, run on real processes."""

from __future__ import annotations

import json
import os
import signal
import time
import urllib.error
import urllib.request
from http import HTTPStatus
from pathlib import Path

import pytest

from tests.unit.scripts.test_oc_router_races import _ensure, _paused, _serving
from tests.unit.scripts.test_oc_router_restart import (
    DB,
    RouterHarness,
    _get,
    _wait,
    harness,
)

__all__ = ["harness"]

REQUESTS = 5


def _servers(directory: Path) -> set[int]:
    return set(_serving(directory, "fake.mjs"))


def _owner(router: RouterHarness, url: str) -> int:
    return int(str(router.owner_pid(url)))


def _delay_start(directory: Path, seconds: int) -> None:
    script = directory / "fake.mjs"
    wait = f"await new Promise((done) => setTimeout(done, {seconds * 1000}))\n"
    script.write_text(wait + script.read_text())


def _failure(url: str) -> tuple[int, str | None, dict[str, str]]:
    with pytest.raises(urllib.error.HTTPError) as failure:
        _get(url)
    error = failure.value
    return error.code, error.headers["Retry-After"], json.loads(error.read())


def test_stuck_owner_is_stopped_and_replaced(
    harness: RouterHarness, tmp_path: Path
) -> None:
    harness.env["OC_ROUTER_STUCK_MS"] = "3000"
    url = _ensure(harness)
    stuck = _owner(harness, url)

    os.kill(stuck, signal.SIGSTOP)
    replacement = _owner(harness, url)

    assert replacement != stuck
    _wait(lambda: stuck not in _servers(tmp_path))
    control = _get(f"{url}/__oc/owners")["controlPid"]
    assert _servers(tmp_path) == {control, replacement}


def test_stuck_control_server_is_stopped_and_replaced(
    harness: RouterHarness, tmp_path: Path
) -> None:
    harness.env["OC_ROUTER_STUCK_MS"] = "3000"
    url = _ensure(harness)
    _get(f"{url}/session/status")
    stuck = _get(f"{url}/__oc/owners")["controlPid"]

    os.kill(stuck, signal.SIGSTOP)
    _get(f"{url}/session/status")

    assert _get(f"{url}/__oc/owners")["controlPid"] != stuck
    _wait(lambda: stuck not in _servers(tmp_path))


@pytest.mark.parametrize(
    ("role", "path"), [("owner", "/session/ses_one"), ("control", "/config")]
)
def test_silent_server_is_kept_and_the_client_is_told_to_retry(
    harness: RouterHarness, tmp_path: Path, role: str, path: str
) -> None:
    url = _ensure(harness)
    owner = _owner(harness, url)
    control = _get(f"{url}/__oc/owners")["controlPid"]
    silent = owner if role == "owner" else control

    with _paused(silent, 60):
        code, retry_after, body = _failure(f"{url}{path}")

    assert code == HTTPStatus.SERVICE_UNAVAILABLE
    assert int(str(retry_after)) > 0
    assert f"(pid {silent})" in body["reason"]
    assert _servers(tmp_path) == {control, owner}


def test_slow_start_is_continued_and_not_repeated(
    harness: RouterHarness, tmp_path: Path
) -> None:
    harness.env["OC_ROUTER_START_WAIT_MS"] = "500"
    _delay_start(tmp_path, 3)
    url = _ensure(harness)

    assert _failure(f"{url}/session/ses_one")[0] == HTTPStatus.SERVICE_UNAVAILABLE

    def served() -> bool:
        try:
            _get(f"{url}/session/ses_one")
        except urllib.error.HTTPError:
            return False
        return True

    _wait(served)
    info = _get(f"{url}/__oc/owners")
    assert _servers(tmp_path) == {info["controlPid"], info["owners"][0]["pid"]}


def test_failed_starts_are_spaced_out(harness: RouterHarness, tmp_path: Path) -> None:
    starts = tmp_path / "starts"
    harness.opencode.write_text(f'#!/bin/bash\necho start >> "{starts}"\nexit 1\n')
    url = _ensure(harness)

    began = time.monotonic()
    for _ in range(REQUESTS):
        code, _retry, body = _failure(f"{url}/session/ses_one")
        assert code == HTTPStatus.SERVICE_UNAVAILABLE
        assert "exited" in body["reason"]

    assert time.monotonic() - began < REQUESTS
    assert len(starts.read_text().splitlines()) < REQUESTS


def test_new_router_takes_over_all_servers_of_a_crashed_one(
    harness: RouterHarness, tmp_path: Path
) -> None:
    url = _ensure(harness)
    owner = _owner(harness, url)
    before = _get(f"{url}/__oc/owners")
    os.kill(before["routerPid"], signal.SIGKILL)

    url = _ensure(harness)

    assert _owner(harness, url) == owner
    _get(f"{url}/session/status")
    assert _get(f"{url}/__oc/owners")["controlPid"] == before["controlPid"]
    assert _servers(tmp_path) == {before["controlPid"], owner}


def test_stop_ends_the_servers_of_a_crashed_router(
    harness: RouterHarness, tmp_path: Path
) -> None:
    url = _ensure(harness)
    harness.owner_pid(url)
    os.kill(_get(f"{url}/__oc/owners")["routerPid"], signal.SIGKILL)

    harness.helper("stop", "--db", DB)

    assert _servers(tmp_path) == set()


@pytest.mark.parametrize("crash", [False, True])
def test_server_that_is_still_starting_is_not_left_behind(
    harness: RouterHarness, tmp_path: Path, crash: bool
) -> None:
    harness.env["OC_ROUTER_START_WAIT_MS"] = "500"
    _delay_start(tmp_path, 5)
    url = _ensure(harness)
    _wait(lambda: bool(_servers(tmp_path)))
    if crash:
        os.kill(_get(f"{url}/__oc/owners")["routerPid"], signal.SIGKILL)

    harness.helper("stop", "--db", DB)

    time.sleep(6)
    assert _servers(tmp_path) == set()


def test_clients_are_reported_without_any_owner(harness: RouterHarness) -> None:
    url = _ensure(harness)
    assert _get(f"{url}/__oc/owners")["clients"] == 0

    with urllib.request.urlopen(f"{url}/global/event", timeout=20):
        assert _get(f"{url}/__oc/owners")["clients"] == 1
