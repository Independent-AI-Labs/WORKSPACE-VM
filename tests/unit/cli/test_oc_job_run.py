"""Tests for the end-of-job router cleanup, run on real processes."""

from __future__ import annotations

import socket
import subprocess
import sys
import time
from collections.abc import Callable, Iterator
from pathlib import Path

import pytest

from workspace.cli import oc_job_run

EXIT_JOB = 7

FAKE_ROUTER = """
import http.server, json, pathlib, sys
state = pathlib.Path(sys.argv[0]).parent
class Handler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path == "/__oc/owners":
            clients = int((state / "clients").exists())
            owners = [] if clients else [{"sessionID": "ses_one"}]
            body = {"clients": clients, "owners": owners}
        else:
            busy = (state / "busy").exists()
            body = {"ses_one": {"type": "busy"}} if busy else {}
        self.send_response(500 if (state / "broken").exists() else 200)
        self.end_headers()
        self.wfile.write(json.dumps(body).encode())
    def log_message(self, *args):
        pass
server = http.server.HTTPServer(("127.0.0.1", int(sys.argv[-1])), Handler)
(state / "ready").touch()
server.serve_forever()
"""

StartRouter = Callable[[], subprocess.Popen[bytes]]


@pytest.fixture
def start_router(tmp_path: Path, unused_port: int) -> Iterator[StartRouter]:
    started: list[subprocess.Popen[bytes]] = []

    def start() -> subprocess.Popen[bytes]:
        script = tmp_path / oc_job_run.ROUTER_SCRIPT
        script.write_text(FAKE_ROUTER)
        command = [sys.executable, str(script), "serve", "--db", "x.db"]
        router = subprocess.Popen([*command, "--port", str(unused_port)])
        started.append(router)
        deadline = time.monotonic() + 10
        while not (tmp_path / "ready").exists():
            assert time.monotonic() < deadline, "router did not start"
            time.sleep(0.05)
        (tmp_path / "cgroup.procs").write_text(f"{router.pid}\n{2**22 + 1}\n")
        return router

    yield start
    for router in started:
        router.kill()
        router.wait()


@pytest.fixture
def unused_port() -> int:
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        return int(probe.getsockname()[1])


def test_unused_router_is_stopped(tmp_path: Path, start_router: StartRouter) -> None:
    router = start_router()

    oc_job_run.clean_up(tmp_path)

    assert router.wait(timeout=5) != 0


@pytest.mark.parametrize("use", ["clients", "busy"])
def test_router_used_by_another_session_is_kept(
    tmp_path: Path, start_router: StartRouter, use: str
) -> None:
    router = start_router()
    (tmp_path / use).touch()

    oc_job_run.clean_up(tmp_path)

    assert router.poll() is None


def test_router_with_unknown_state_is_kept(
    tmp_path: Path, start_router: StartRouter
) -> None:
    router = start_router()
    (tmp_path / "broken").touch()

    with pytest.raises(RuntimeError, match="returned HTTP 500"):
        oc_job_run.clean_up(tmp_path)

    assert router.poll() is None


def test_exit_code_of_the_job_is_kept(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    (tmp_path / "cgroup.procs").write_text("")
    monkeypatch.setattr(oc_job_run, "_own_cgroup", lambda: tmp_path)

    assert oc_job_run.main(["/bin/bash", "-c", f"exit {EXIT_JOB}"]) == EXIT_JOB
    assert oc_job_run.main(["/bin/bash", "-c", "kill -TERM $$"]) == 128 + 15
    assert oc_job_run.main([]) != 0
