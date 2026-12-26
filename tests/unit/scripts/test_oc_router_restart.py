"""Tests for the idle-only OpenCode session router restart, run on real routers."""

from __future__ import annotations

import json
import os
import subprocess
import urllib.request
from collections.abc import Iterator
from pathlib import Path

import pytest
from pydantic import BaseModel

from workspace.cli.vpn_core import boot_name, find_workspace_root

ROOT = find_workspace_root()
NODE = ROOT / boot_name() / "node-env" / "bin" / "node"
SCRIPTS = ROOT / "workspace" / "scripts"
DB = "restart-test.db"
EXIT_BUSY = 3

FAKE_OPENCODE = """
import http from 'node:http'
import { existsSync } from 'node:fs'
const port = Number(process.argv[process.argv.indexOf('--port') + 1])
http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1')
  let body = {}
  if (url.pathname === '/global/health') body = { healthy: true }
  else if (url.pathname === '/session/status') {
    if (existsSync(process.env.FAKE_BROKEN_FILE)) res.statusCode = 500
    const inTmp = url.searchParams.get('directory') === '/tmp'
    const busy = inTmp && existsSync(process.env.FAKE_BUSY_FILE)
    body = busy ? { ses_one: { type: 'busy' } } : {}
  } else if (url.pathname.startsWith('/session/')) {
    body = { directory: '/tmp', root: process.env.WORKSPACE_ROOT }
  }
  res.setHeader('content-type', 'application/json')
  res.end(JSON.stringify(body))
}).listen(port, '127.0.0.1')
"""


class RouterHarness(BaseModel):
    env: dict[str, str]
    opencode: Path
    busy: Path
    broken: Path

    def helper(self, *args: str) -> str:
        output = subprocess.check_output(
            [str(NODE), str(SCRIPTS / "oc-session-router.mjs"), *args],
            env=self.env,
            text=True,
            timeout=60,
        )
        return output.strip()

    def restart(self, *args: str) -> str:
        return subprocess.check_output(
            [str(NODE), str(SCRIPTS / "oc-router-restart.mjs"), *args],
            env={**self.env, "WORKSPACE_ROOT": str(ROOT)},
            text=True,
            timeout=90,
        )


def _get(url: str) -> dict[str, object]:
    with urllib.request.urlopen(url, timeout=20) as response:
        return json.loads(response.read())


@pytest.fixture
def harness(tmp_path: Path) -> Iterator[RouterHarness]:
    script = tmp_path / "fake.mjs"
    script.write_text(FAKE_OPENCODE)
    opencode = tmp_path / "opencode"
    opencode.write_text(f'#!/bin/bash\nexec "{NODE}" "{script}" "$@"\n')
    opencode.chmod(0o755)
    old_root = tmp_path / "old-root"
    old_root.mkdir()
    busy = tmp_path / "busy"
    broken = tmp_path / "broken"
    env = {
        **os.environ,
        "XDG_RUNTIME_DIR": str(tmp_path),
        "WORKSPACE_ROOT": str(old_root),
        "FAKE_BUSY_FILE": str(busy),
        "FAKE_BROKEN_FILE": str(broken),
    }
    result = RouterHarness(env=env, opencode=opencode, busy=busy, broken=broken)
    try:
        yield result
    finally:
        result.helper("stop", "--db", DB)


def test_idle_router_restarts_on_same_port_with_new_root(
    harness: RouterHarness,
) -> None:
    url = harness.helper("ensure", "--db", DB, "--opencode", str(harness.opencode))
    assert _get(f"{url}/session/ses_one")["root"] == harness.env["WORKSPACE_ROOT"]
    before = _get(f"{url}/__oc/owners")

    harness.restart("--missing-root")

    after = _get(f"{url}/__oc/owners")
    assert after["routerPid"] != before["routerPid"]
    assert after["owners"] == []
    assert _get(f"{url}/session/ses_one")["root"] == str(ROOT)

    harness.restart("--missing-root")
    assert _get(f"{url}/__oc/owners")["routerPid"] == after["routerPid"]


@pytest.mark.parametrize(("state", "code"), [("busy", EXIT_BUSY), ("broken", 1)])
def test_router_is_left_alone_unless_confirmed_idle(
    harness: RouterHarness, state: str, code: int
) -> None:
    url = harness.helper("ensure", "--db", DB, "--opencode", str(harness.opencode))
    _get(f"{url}/session/ses_one")
    before = _get(f"{url}/__oc/owners")
    marker = harness.busy if state == "busy" else harness.broken
    marker.touch()

    with pytest.raises(subprocess.CalledProcessError) as failure:
        harness.restart("--db", DB)

    assert failure.value.returncode == code, failure.value.output
    assert _get(f"{url}/__oc/owners") == before


def test_dry_run_changes_nothing(harness: RouterHarness) -> None:
    url = harness.helper("ensure", "--db", DB, "--opencode", str(harness.opencode))
    _get(f"{url}/session/status")  # waits for the control server to start
    before = _get(f"{url}/__oc/owners")

    output = harness.restart("--all", "--dry-run")

    assert f"{DB}: selected" in output
    assert _get(f"{url}/__oc/owners") == before
