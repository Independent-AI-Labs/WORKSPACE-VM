"""Runs one oc background job, then stops the session router the job started.

The job unit stays loaded after the job ends, so a router left behind would keep
its servers and their memory until someone removed the job.
"""

from __future__ import annotations

import http.client
import json
import os
import signal
import subprocess
import sys
import time
from pathlib import Path
from typing import NamedTuple

ROUTER_SCRIPT = "oc-session-router.mjs"
REQUEST_TIMEOUT_SEC = 60
STOP_TIMEOUT_SEC = 15
MIN_ARGS = 2

type Json = dict[str, Json] | list[Json] | str | int | float | bool | None


class JobRouter(NamedTuple):
    pid: int
    port: int


def _command_line(pid: int) -> list[str]:
    """Return the arguments of a process, or nothing when it is gone."""
    try:
        raw = Path(f"/proc/{pid}/cmdline").read_bytes()
    except (FileNotFoundError, ProcessLookupError):
        return []
    return raw.decode(errors="replace").split("\0")


def _is_router(args: list[str]) -> bool:
    return "serve" in args and any(Path(arg).name == ROUTER_SCRIPT for arg in args)


def job_routers(cgroup: Path) -> list[JobRouter]:
    """Find the routers in the job's own cgroup, not those started elsewhere."""
    routers = []
    for line in (cgroup / "cgroup.procs").read_text(encoding="utf-8").split():
        args = _command_line(int(line))
        if _is_router(args):
            port = int(args[args.index("--port") + 1])
            routers.append(JobRouter(pid=int(line), port=port))
    return routers


def _own_cgroup() -> Path:
    for line in Path("/proc/self/cgroup").read_text(encoding="utf-8").splitlines():
        if line.startswith("0::"):
            return Path("/sys/fs/cgroup") / line.removeprefix("0::/")
    msg = "no cgroup v2 entry in /proc/self/cgroup"
    raise RuntimeError(msg)


def _get_object(port: int, path: str) -> dict[str, Json]:
    connection = http.client.HTTPConnection(
        "127.0.0.1", port, timeout=REQUEST_TIMEOUT_SEC
    )
    try:
        connection.request("GET", path)
        response = connection.getresponse()
        body: Json = json.loads(response.read())
    finally:
        connection.close()
    if response.status != http.client.OK or not isinstance(body, dict):
        msg = f"{path} on port {port} returned HTTP {response.status}"
        raise RuntimeError(msg)
    return body


def in_use(router: JobRouter) -> bool:
    """Other sessions share this router when they use the same database."""
    info = _get_object(router.port, "/__oc/owners")
    if info["clients"]:
        return True
    if not info["owners"]:
        return False
    states = _get_object(router.port, "/session/status").values()
    return any(isinstance(s, dict) and s.get("type") != "idle" for s in states)


def stop_router(router: JobRouter) -> None:
    """The router stops its own servers when it receives SIGTERM."""
    os.kill(router.pid, signal.SIGTERM)
    deadline = time.monotonic() + STOP_TIMEOUT_SEC
    while _is_router(_command_line(router.pid)):
        if time.monotonic() > deadline:
            msg = f"router {router.pid} did not stop"
            raise RuntimeError(msg)
        time.sleep(0.1)


def clean_up(cgroup: Path) -> None:
    for router in job_routers(cgroup):
        if in_use(router):
            print(f"oc bg: router {router.pid} is in use, left running")
            continue
        stop_router(router)
        print(f"oc bg: stopped router {router.pid}")


def main(argv: list[str]) -> int:
    if len(argv) < MIN_ARGS:
        print("oc bg: usage: oc_job_run.py <entrypoint> <args...>", file=sys.stderr)
        return 2
    code = subprocess.call(argv)
    try:
        clean_up(_own_cgroup())
    except (
        *(OSError, RuntimeError, http.client.HTTPException),
        *(KeyError, TypeError, ValueError),
    ) as exc:
        # The job's own result stays the exit code; the journal shows this error.
        print(f"oc bg: router cleanup failed: {exc}", file=sys.stderr)
    return code if code >= 0 else 128 - code


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
