"""Server lifecycle tests for the oc2 router, run on real OpenCode 2 servers."""

from __future__ import annotations

import json
import os
import signal
import time
import urllib.error
from collections.abc import Callable
from http import HTTPStatus

import pytest

from tests.unit.scripts.test_opencode2_sessions import Stack, _alive, _wait, stack

__all__ = ["stack"]

REQUESTS = 4
START_SECONDS = 90


def _attempt[T](request: Callable[[], T]) -> tuple[T | None, int]:
    """Return the result, or the seconds to wait when the router answers 503."""
    try:
        return request(), 0
    except urllib.error.HTTPError as error:
        if error.code != HTTPStatus.SERVICE_UNAVAILABLE:
            raise
        return None, int(error.headers["Retry-After"])


def _when_ready[T](request: Callable[[], T]) -> T | None:
    """Repeat a request while the router answers 503, as it tells its clients to.

    On a busy machine a server can need longer to start than the router waits.
    """
    deadline = time.monotonic() + START_SECONDS
    result, seconds = _attempt(request)
    while seconds:
        assert time.monotonic() < deadline, "the router stayed unavailable"
        time.sleep(seconds)
        result, seconds = _attempt(request)
    return result


def _start(stack: Stack, **env: str) -> str:
    """Start the router and one idle owner that is not reaped during the test."""
    stack.env |= {"OC2_OWNER_IDLE_MS": "600000", **env}
    stack.start()
    session = _when_ready(stack.new_session)
    assert session
    _when_ready(lambda: _prompt(stack, session))
    _wait(lambda: not stack.api("GET", "/api/session/active")["data"])
    return session


def _prompt(stack: Stack, session: str) -> None:
    stack.api("POST", f"/api/session/{session}/prompt", {"text": "hello"})


def _failure(stack: Stack, session: str) -> tuple[int, str | None, str]:
    with pytest.raises(urllib.error.HTTPError) as failure:
        _prompt(stack, session)
    error = failure.value
    return error.code, error.headers["Retry-After"], json.loads(error.read())["error"]


def _control(stack: Stack) -> int:
    return int(stack.api("GET", "/__oc2/owners")["controlPid"])


def test_stuck_servers_are_stopped_and_replaced(stack: Stack) -> None:
    session = _start(stack, OC2_ROUTER_STUCK_MS="3000")
    owner = stack.owners()[session]["pid"]
    control = _control(stack)

    os.kill(owner, signal.SIGSTOP)
    _prompt(stack, session)
    os.kill(control, signal.SIGSTOP)
    stack.api("GET", "/api/session")

    assert stack.owners()[session]["pid"] != owner
    assert _control(stack) != control
    _wait(lambda: not _alive(owner) and not _alive(control))


def test_silent_owner_is_kept_and_the_client_is_told_to_retry(stack: Stack) -> None:
    session = _start(stack)
    owner = stack.owners()[session]["pid"]

    os.kill(owner, signal.SIGSTOP)
    try:
        code, retry_after, error = _failure(stack, session)
    finally:
        os.kill(owner, signal.SIGCONT)

    assert code == HTTPStatus.SERVICE_UNAVAILABLE
    assert int(str(retry_after)) > 0
    assert f"(pid {owner})" in error
    _when_ready(lambda: _prompt(stack, session))
    assert stack.owners()[session]["pid"] == owner


def test_new_router_takes_over_the_control_server(stack: Stack) -> None:
    session = _start(stack)
    owner = stack.owners()[session]["pid"]
    control = _control(stack)
    (router,) = stack.pids
    os.kill(router, signal.SIGKILL)
    _wait(lambda: not _alive(router))

    stack.start()
    stack.api("GET", "/api/session")

    assert _control(stack) == control
    assert stack.owners()[session]["pid"] == owner


def test_failed_starts_are_spaced_out(stack: Stack) -> None:
    starts = stack.home / "starts"
    broken = stack.home / "broken"
    broken.write_text(f'#!/bin/bash\necho start >> "{starts}"\nexit 1\n')
    broken.chmod(0o755)
    stack.binary = broken
    stack.start()

    began = time.monotonic()
    for _ in range(REQUESTS):
        with pytest.raises(urllib.error.HTTPError) as failure:
            stack.api("GET", "/api/session")
        assert failure.value.code == HTTPStatus.SERVICE_UNAVAILABLE

    assert time.monotonic() - began < REQUESTS
    assert len(starts.read_text().splitlines()) < REQUESTS
