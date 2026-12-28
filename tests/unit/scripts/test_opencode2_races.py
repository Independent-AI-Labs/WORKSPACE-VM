"""Race tests for the oc2 router, run on real OpenCode 2 servers."""

from __future__ import annotations

import os
import signal
import threading

from tests.unit.scripts.test_opencode2_sessions import Stack, _alive, _wait, stack

__all__ = ["stack"]


def test_slow_router_is_reused(stack: Stack) -> None:
    stack.start()
    url = stack.url
    (router,) = stack.pids
    os.kill(router, signal.SIGSTOP)
    resume = threading.Timer(4, os.kill, (router, signal.SIGCONT))
    resume.start()
    try:
        stack.start()
    finally:
        resume.cancel()
        os.kill(router, signal.SIGCONT)

    assert stack.url == url
    assert stack.pids == {router}


def test_hung_router_is_an_error_and_not_replaced(stack: Stack) -> None:
    stack.start()
    (router,) = stack.pids
    os.kill(router, signal.SIGSTOP)
    try:
        result = stack.run(stack.ensure_command())
    finally:
        os.kill(router, signal.SIGCONT)
    stack.remember_router()

    assert result.returncode != 0
    assert f"(pid {router}) is running but did not answer" in result.stderr
    assert stack.pids == {router}


def test_new_router_keeps_a_slow_owner(stack: Stack) -> None:
    stack.start()
    session = stack.new_session()
    stack.endpoint.gate.clear()
    stack.api("POST", f"/api/session/{session}/prompt", {"text": "hello"})
    _wait(lambda: stack.endpoint.requests)
    owner = stack.owners()[session]["pid"]
    (router,) = stack.pids
    os.kill(router, signal.SIGKILL)
    _wait(lambda: not _alive(router))
    os.kill(owner, signal.SIGSTOP)
    try:
        stack.start()
        adopted = stack.owners()
    finally:
        os.kill(owner, signal.SIGCONT)

    assert adopted[session]["pid"] == owner
