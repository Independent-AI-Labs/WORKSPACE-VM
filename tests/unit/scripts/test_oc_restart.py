"""Tests for oc-status and oc-restart, run on real session routers."""

from __future__ import annotations

import base64
import io
import json
import os
import pty
import signal
import socket
import subprocess
import sys
import urllib.error
import urllib.request
from contextlib import redirect_stderr, redirect_stdout
from http import HTTPStatus
from pathlib import Path
from typing import Any

import pytest

from tests.unit.scripts.test_oc_router_restart import (
    DB,
    NODE,
    ROOT,
    SCRIPTS,
    RouterHarness,
    _get,
    _wait,
    harness,
)
from workspace.cli import oc_restart
from workspace.cli.oc_sessions import LEFT_ALONE
from workspace.cli.process import run

__all__ = ["harness"]
PASSWORD = "restart-test-pass"
HELPER = SCRIPTS / "oc-sessions.mjs"

# Starts two servers but reports only the first one.
FORGETFUL_ROUTER = """
import { spawn } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import http from 'node:http'
const start = () => spawn(process.execPath, ['serve'], { argv0: 'opencode' }).pid
const pids = [start(), start()]
const port = Number(process.argv[process.argv.indexOf('--port') + 1])
http.createServer((req, res) => {
  const info = { routerPid: process.pid, controlPid: pids[0], clients: 0, owners: [] }
  res.end(JSON.stringify(info))
}).listen(port, '127.0.0.1', () => writeFileSync('children', JSON.stringify(pids)))
"""


def _command(*args: str) -> list[str]:
    return [sys.executable, "-m", "workspace.cli.oc_restart", *args, "--source", "host"]


def _env(harness: RouterHarness) -> dict[str, str]:
    home = str(Path(harness.env["XDG_RUNTIME_DIR"]) / "oc2-home")
    return {**harness.env, "OC2_HOME": home}


class _Input(io.StringIO):
    """Empty input that can claim to be a terminal."""

    def __init__(self, terminal: bool) -> None:
        super().__init__("")
        self.terminal = terminal

    def isatty(self) -> bool:
        return self.terminal


def _cli(
    harness: RouterHarness, *args: str, source: str = "host", terminal: bool = False
) -> subprocess.CompletedProcess[str]:
    """Run the command in this process, so that coverage sees it."""
    command = [*args, "--source", source]
    env = _env(harness)
    stdout, stderr = io.StringIO(), io.StringIO()
    with pytest.MonkeyPatch.context() as patch:
        for name in os.environ.keys() - env.keys():
            patch.delenv(name)
        for name, value in env.items():
            patch.setenv(name, value)
        patch.setattr(sys, "stdin", _Input(terminal))
        with redirect_stdout(stdout), redirect_stderr(stderr):
            code = oc_restart.main(command)
    return subprocess.CompletedProcess(
        command, code, stdout.getvalue(), stderr.getvalue()
    )


def _start(harness: RouterHarness) -> str:
    url = harness.helper("ensure", "--db", DB, "--opencode", str(harness.opencode))
    _get(f"{url}/session/status")  # waits for the control server to start
    return url


def _session(harness: RouterHarness) -> dict[str, Any]:
    result = _cli(harness, "status", "--json")
    assert result.returncode == 0, result.stderr
    routers = json.loads(result.stdout)["routers"]
    assert [router["db"] for router in routers] == [DB]
    return routers[0]["sessions"][0]


def test_status_reports_each_state(harness: RouterHarness, tmp_path: Path) -> None:
    url = _start(harness)
    pid = harness.owner_pid(url)
    idle = _session(harness)
    assert (idle["state"], idle["pid"]) == ("idle", pid)

    harness.busy.touch()
    assert _session(harness)["state"] == "running"
    (tmp_path / "ask").touch()
    assert _session(harness)["state"] == "waiting"
    harness.broken.touch()
    assert _session(harness)["state"] == "unknown"


def test_idle_session_restarts_and_its_router_stays(harness: RouterHarness) -> None:
    url = _start(harness)
    pid = harness.owner_pid(url)
    router = _get(f"{url}/__oc/owners")["routerPid"]

    result = _cli(harness, "restart")

    assert result.returncode == 0, result.stdout + result.stderr
    after = _get(f"{url}/__oc/owners")
    assert after["routerPid"] == router
    assert [owner["sessionID"] for owner in after["owners"]] == ["ses_one"]
    assert after["owners"][0]["pid"] != pid
    assert not Path(f"/proc/{pid}").exists()


@pytest.mark.parametrize("marker", ["busy", "ask", "broken"])
def test_session_that_is_not_idle_is_left_alone(
    harness: RouterHarness, tmp_path: Path, marker: str
) -> None:
    url = _start(harness)
    harness.owner_pid(url)
    before = _get(f"{url}/__oc/owners")
    (tmp_path / marker).touch()

    result = _cli(harness, "restart")

    assert result.returncode == LEFT_ALONE, result.stdout + result.stderr
    assert "ses_one" in result.stdout
    assert _get(f"{url}/__oc/owners") == before


def test_endpoint_refuses_a_busy_session(harness: RouterHarness) -> None:
    url = _start(harness)
    pid = harness.owner_pid(url)
    harness.busy.touch()

    with pytest.raises(urllib.error.HTTPError) as failure:
        _get(f"{url}/__oc/restart?session=ses_one", "POST")

    assert failure.value.code == HTTPStatus.CONFLICT
    assert _get(f"{url}/__oc/owners")["owners"][0]["pid"] == pid


def test_endpoint_starts_no_server_for_a_stopped_session(
    harness: RouterHarness,
) -> None:
    url = _start(harness)
    assert _get(f"{url}/__oc/restart?session=ses_one", "POST") == {
        "sessionID": "ses_one"
    }
    assert _get(f"{url}/__oc/owners")["owners"] == []


def test_dry_run_changes_nothing(harness: RouterHarness) -> None:
    url = _start(harness)
    harness.owner_pid(url)
    before = _get(f"{url}/__oc/owners")

    result = _cli(harness, "restart", "--dry-run")

    assert result.returncode == 0, result.stderr
    assert "Ready to restart: 1" in result.stdout
    assert _get(f"{url}/__oc/owners") == before


def test_whole_router_restarts_on_the_same_port(harness: RouterHarness) -> None:
    url = _start(harness)
    before = _get(f"{url}/__oc/owners")["routerPid"]

    result = _cli(harness, "restart", "--routers")

    assert result.returncode == 0, result.stdout + result.stderr
    assert _get(f"{url}/__oc/owners")["routerPid"] != before


def _read_until(terminal: int, text: str) -> str:
    output = ""
    while text not in output:
        output += os.read(terminal, 4096).decode()
    return output


@pytest.mark.parametrize("paused", [True, False])
def test_prompt_waits_for_the_user_to_pause_the_session(
    harness: RouterHarness, paused: bool
) -> None:
    url = _start(harness)
    pid = harness.owner_pid(url)
    harness.busy.touch()
    terminal, child = pty.openpty()
    # Python writes the prompt to stderr.
    streams = {"stdin": child, "stdout": child, "stderr": child}
    with subprocess.Popen(
        _command("restart"), cwd=ROOT, env=_env(harness), **streams
    ) as process:
        try:
            _read_until(terminal, "or s to skip")
            os.write(terminal, b"\n")
            _read_until(terminal, "or s to skip")
            assert _get(f"{url}/__oc/owners")["owners"][0]["pid"] == pid
            if paused:
                harness.busy.unlink()
            os.write(terminal, b"\n" if paused else b"s\n")
            code = process.wait(timeout=60)
        finally:
            process.kill()
            os.close(child)
            os.close(terminal)

    assert code == (0 if paused else LEFT_ALONE)
    owner = _get(f"{url}/__oc/owners")["owners"][0]["pid"]
    assert (owner != pid) is paused


def _list_unmanaged(directory: Path) -> set[int]:
    """Run the helper the way oc_sessions.py does and return the unmanaged PIDs."""
    env = {
        **os.environ,
        "XDG_RUNTIME_DIR": str(directory),
        "OC2_HOME": str(directory / "oc2-home"),
    }
    command = [str(NODE), "--input-type=module", "-e", HELPER.read_text()]
    result = run(
        [*command, "list", "registry"], env=env, capture_output=True, text=True
    )
    found = json.loads(result.stdout)
    assert [router.get("problem") for router in found["routers"]] == [None]
    return {item["pid"] for item in found["unmanaged"]}


def test_server_that_its_router_lost_is_reported(tmp_path: Path) -> None:
    script = tmp_path / "oc-session-router.mjs"
    script.write_text(FORGETFUL_ROUTER)
    (tmp_path / "serve").write_text("setInterval(() => {}, 1000)\n")
    children = tmp_path / "children"
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        port = str(probe.getsockname()[1])
    command = [str(NODE), str(script), "serve", "--db", DB, "--port", port]
    with subprocess.Popen(command, cwd=tmp_path, start_new_session=True) as router:
        try:
            _wait(lambda: children.exists() and bool(children.read_text()))
            tracked, lost = json.loads(children.read_text())
            registry = tmp_path / "workspace-oc-router" / "routers.json"
            registry.parent.mkdir()
            registry.write_text(json.dumps({"entries": {DB: {"pid": router.pid}}}))

            unmanaged = _list_unmanaged(tmp_path)
        finally:
            os.killpg(router.pid, signal.SIGKILL)

    assert lost in unmanaged
    assert tracked not in unmanaged


def _get_with_password(url: str) -> dict[str, Any]:
    login = base64.b64encode(f"opencode:{PASSWORD}".encode()).decode()
    request = urllib.request.Request(url, headers={"Authorization": f"Basic {login}"})
    with urllib.request.urlopen(request, timeout=20) as response:
        return json.loads(response.read())


def test_router_with_a_password_restarts_and_still_refuses_strangers(
    harness: RouterHarness, tmp_path: Path
) -> None:
    harness.env["OPENCODE_SERVER_PASSWORD"] = PASSWORD
    (tmp_path / "ask").touch()
    url = _start(harness)
    _get_with_password(f"{url}/session/ses_one")
    pid = _get(f"{url}/__oc/owners")["owners"][0]["pid"]

    assert _get(f"{url}/question") == [], "a stranger must not read questions"
    assert _get_with_password(f"{url}/question") == [{"id": "que_1"}]
    with pytest.raises(urllib.error.HTTPError) as failure:
        _get(f"{url}/session?directory=/tmp", "POST")
    assert failure.value.code == HTTPStatus.UNAUTHORIZED

    (tmp_path / "ask").unlink()
    result = _cli(harness, "restart")
    assert result.returncode == 0, result.stdout + result.stderr
    assert _get(f"{url}/__oc/owners")["owners"][0]["pid"] != pid
