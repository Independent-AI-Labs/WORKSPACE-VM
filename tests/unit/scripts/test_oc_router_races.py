"""Race tests for the OpenCode session router, run on real routers and processes."""

from __future__ import annotations

import os
import signal
import subprocess
import threading
import urllib.error
from collections.abc import Iterator
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from pathlib import Path

import pytest

from tests.unit.scripts.test_oc_router_restart import (
    DB,
    NODE,
    SCRIPTS,
    RouterHarness,
    _get,
    harness,
)

__all__ = ["harness"]

STARTS = 8
# Longer than one health check, shorter than the router's wait for a live process.
PAUSE_SECONDS = 4


def _ensure(router: RouterHarness) -> str:
    return router.helper("ensure", "--db", DB, "--opencode", str(router.opencode))


def _command_line(path: Path) -> str:
    """The command of a process, or nothing when it ended during the scan."""
    try:
        return path.read_bytes().decode(errors="replace")
    except (FileNotFoundError, ProcessLookupError):
        return ""


def _serving(directory: Path, word: str) -> list[int]:
    """PIDs of the servers under this test directory whose command contains word."""
    found = []
    for path in Path("/proc").glob("[0-9]*/cmdline"):
        line = _command_line(path)
        if "\0serve\0" in line and word in line and str(directory) in line:
            found.append(int(path.parent.name))
    return found


@contextmanager
def _paused(pid: int, seconds: float) -> Iterator[None]:
    os.kill(pid, signal.SIGSTOP)
    timer = threading.Timer(seconds, os.kill, (pid, signal.SIGCONT))
    timer.start()
    try:
        yield
    finally:
        timer.cancel()
        os.kill(pid, signal.SIGCONT)


def test_slow_router_is_reused(harness: RouterHarness, tmp_path: Path) -> None:
    url = _ensure(harness)
    pid = _get(f"{url}/__oc/owners")["routerPid"]

    with _paused(pid, PAUSE_SECONDS):
        assert _ensure(harness) == url

    assert _serving(tmp_path, "oc-session-router.mjs") == [pid]


def test_hung_router_is_an_error_and_not_replaced(
    harness: RouterHarness, tmp_path: Path
) -> None:
    url = _ensure(harness)
    pid = _get(f"{url}/__oc/owners")["routerPid"]

    with _paused(pid, 60), pytest.raises(subprocess.CalledProcessError) as failure:
        subprocess.run(
            [
                str(NODE),
                str(SCRIPTS / "oc-session-router.mjs"),
                *("ensure", "--db", DB, "--opencode", str(harness.opencode)),
            ],
            env=harness.env,
            capture_output=True,
            text=True,
            check=True,
        )

    assert failure.value.returncode == 1
    assert f"(pid {pid}) is running but did not answer" in failure.value.stderr
    assert _serving(tmp_path, "oc-session-router.mjs") == [pid]


def test_slow_owner_is_reused(harness: RouterHarness) -> None:
    url = _ensure(harness)
    pid = harness.owner_pid(url)

    with _paused(int(str(pid)), PAUSE_SECONDS):
        assert harness.owner_pid(url) == pid


def test_hung_owner_is_an_error_and_not_replaced(harness: RouterHarness) -> None:
    url = _ensure(harness)
    pid = harness.owner_pid(url)

    with _paused(int(str(pid)), 60), pytest.raises(urllib.error.HTTPError):
        _get(f"{url}/session/ses_one")

    assert harness.owner_pid(url) == pid


def test_dead_owner_is_replaced(harness: RouterHarness) -> None:
    url = _ensure(harness)
    pid = harness.owner_pid(url)
    os.kill(int(str(pid)), signal.SIGKILL)

    assert harness.owner_pid(url) != pid


def test_parallel_requests_share_one_owner(
    harness: RouterHarness, tmp_path: Path
) -> None:
    url = _ensure(harness)
    control = _get(f"{url}/session/status") or _get(f"{url}/__oc/owners")["controlPid"]

    with ThreadPoolExecutor(STARTS) as pool:
        list(pool.map(lambda _: _get(f"{url}/session/ses_one"), range(STARTS)))

    owner = harness.owner_pid(url)
    assert sorted(_serving(tmp_path, "fake.mjs")) == sorted([control, owner])


def test_parallel_starts_ignore_a_leftover_lock_file(
    harness: RouterHarness, tmp_path: Path
) -> None:
    runtime = tmp_path / "workspace-oc-router"
    runtime.mkdir()
    (runtime / "routers.lock").write_text(f"{os.getpid()}\n")

    with ThreadPoolExecutor(STARTS) as pool:
        urls = set(pool.map(lambda _: _ensure(harness), range(STARTS)))

    assert len(urls) == 1
    assert len(_serving(tmp_path, "oc-session-router.mjs")) == 1
