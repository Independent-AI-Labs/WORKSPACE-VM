"""Live tests for restarting OpenCode 2 sessions through oc-restart."""

from __future__ import annotations

import subprocess
import sys

from tests.unit.scripts.test_opencode2_sessions import DB, ROOT, Stack, _wait, stack
from workspace.cli.oc_sessions import LEFT_ALONE
from workspace.cli.process import run_result

__all__ = ["stack"]


def _restart(stack: Stack, *args: str) -> subprocess.CompletedProcess[str]:
    command = [sys.executable, "-m", "workspace.cli.oc_restart", "restart"]
    runtime = stack.home / "xdg-runtime"
    return run_result(
        [*command, "--source", "oc2", *args],
        cwd=ROOT,
        env={**stack.env, "XDG_RUNTIME_DIR": str(runtime)},
        input="",
        capture_output=True,
        text=True,
        timeout=120,
    )


def test_busy_session_stays_and_idle_session_restarts(stack: Stack) -> None:
    stack.env["OC2_OWNER_IDLE_MS"] = "600000"
    stack.start()
    session = stack.new_session()
    stack.endpoint.gate.clear()
    stack.api("POST", f"/api/session/{session}/prompt", {"text": "hello"})
    _wait(lambda: stack.endpoint.requests)
    pid = stack.owners()[session]["pid"]

    left = _restart(stack)
    assert left.returncode == LEFT_ALONE, left.stdout + left.stderr
    assert "running" in left.stdout
    assert stack.owners()[session]["pid"] == pid

    stack.endpoint.gate.set()
    _wait(lambda: not stack.api("GET", "/api/session/active")["data"])
    done = _restart(stack)
    assert done.returncode == 0, done.stdout + done.stderr
    assert stack.owners()[session]["pid"] != pid


def test_whole_router_restarts_on_the_same_port(stack: Stack) -> None:
    stack.start()
    stack.api("GET", "/api/session/active")  # waits for the control server
    before = stack.api("GET", "/__oc2/owners")

    result = _restart(stack, "--routers", "--db", DB)

    stack.remember_router()
    assert result.returncode == 0, result.stdout + result.stderr
    assert stack.api("GET", "/__oc2/owners")["routerPid"] != before["routerPid"]
