"""oc2 --set-ctx changes one session only, checked on real OpenCode 2 servers."""

from __future__ import annotations

import base64
import json
import subprocess
import urllib.request
from pathlib import Path

from tests.unit.scripts.test_opencode2_sessions import (
    DB,
    OC2,
    PASSWORD,
    Stack,
    _wait,
    stack,
)

__all__ = ["stack"]

DEFAULT = 100000
SIZE = 54321
EXIT_USAGE = 2
# How long the router lets a normal request wait for a server that is starting.
ROUTER_WAIT_SECONDS = 20


def _set_context(stack: Stack, *args: str) -> subprocess.CompletedProcess[str]:
    """Run the wrapper with a client that only prints its arguments."""
    client = stack.home.parent / "client"
    client.write_text('#!/bin/bash\nprintf "%s\\n" "$@"\n', encoding="utf-8")
    client.chmod(0o755)
    env, stack.env = stack.env, {**stack.env, "OC2_BINARY": str(client)}
    try:
        command = [str(OC2), "--db", DB, "--set-ctx", "Local/One", str(SIZE), *args]
        return stack.run(command)
    finally:
        stack.env = env


def _context(stack: Stack, session: str) -> int:
    """Ask the live server of a session for the limit it uses."""
    credentials = base64.b64encode(f"opencode:{PASSWORD}".encode()).decode()
    port = stack.owners()[session]["port"]
    request = urllib.request.Request(
        f"http://127.0.0.1:{port}/api/model?location[directory]={stack.project}",
        headers={"Authorization": f"Basic {credentials}"},
    )
    with urllib.request.urlopen(request, timeout=30) as response:
        models = json.loads(response.read())["data"]
    return next(item for item in models if item["id"] == "one")["limit"]["context"]


def _prompt(stack: Stack, session: str) -> None:
    stack.api("POST", f"/api/session/{session}/prompt", {"text": "hello"})


def test_running_router_changes_the_resumed_session_only(stack: Stack) -> None:
    stack.env["OC2_OWNER_IDLE_MS"] = "60000"
    stack.start()
    changed, other = stack.new_session(), stack.new_session()
    _prompt(stack, changed)
    _prompt(stack, other)
    _wait(lambda: not stack.api("GET", "/api/session/active")["data"])
    before = stack.owners()
    assert _context(stack, changed) == DEFAULT

    result = _set_context(stack, "--session", changed)

    assert result.returncode == 0, result.stderr
    assert result.stdout.split() == ["--server", stack.url, "--session", changed]
    after = stack.owners()
    assert after[changed]["pid"] != before[changed]["pid"]
    assert after[other]["pid"] == before[other]["pid"]
    assert _context(stack, changed) == SIZE
    assert _context(stack, other) == DEFAULT


def test_slow_start_still_applies_the_limit(stack: Stack, tmp_path: Path) -> None:
    slow = tmp_path / "slow-opencode"
    slow.write_text(
        "#!/bin/bash\n"
        f'if [[ "$OPENCODE_CONFIG_CONTENT" == *{SIZE}* ]]; then '
        f"sleep {ROUTER_WAIT_SECONDS + 2}; fi\n"
        f'exec "{stack.binary}" "$@"\n',
        encoding="utf-8",
    )
    slow.chmod(0o755)
    stack.binary = slow
    stack.env["OC2_OWNER_IDLE_MS"] = "60000"
    stack.start()
    session = stack.new_session()

    result = _set_context(stack, "--session", session)

    assert result.returncode == 0, result.stderr
    assert _context(stack, session) == SIZE
    saved = stack.home / "run" / "router" / f"{DB}.contexts.json"
    assert str(SIZE) in saved.read_text(encoding="utf-8")


def test_busy_session_is_kept(stack: Stack) -> None:
    stack.start()
    session = stack.new_session()
    stack.endpoint.gate.clear()
    _prompt(stack, session)
    _wait(lambda: stack.endpoint.requests)
    before = stack.owners()[session]["pid"]

    result = _set_context(stack, "--session", session)

    assert result.returncode == EXIT_USAGE
    assert f"session {session} is busy" in result.stderr
    assert stack.owners()[session]["pid"] == before
    assert _context(stack, session) == DEFAULT


def test_limit_of_a_new_run_session_survives_an_idle_stop(stack: Stack) -> None:
    stack.start()

    result = _set_context(stack, "do it", "--title", "My task")

    assert result.returncode == 0, result.stderr
    args = result.stdout.splitlines()
    assert args[0] == "run"
    session = args[args.index("--session") + 1]
    assert "do it" in args
    info = stack.api("GET", f"/api/session/{session}")["data"]
    assert info["title"] == "My task"
    _wait(lambda: session not in stack.owners())
    _prompt(stack, session)
    assert _context(stack, session) == SIZE
