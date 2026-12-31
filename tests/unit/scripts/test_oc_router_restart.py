"""Tests for the idle-only OpenCode session router restart, run on real routers."""

from __future__ import annotations

import json
import os
import subprocess
import time
import urllib.error
import urllib.request
from collections.abc import Callable, Iterator
from http import HTTPStatus
from pathlib import Path
from typing import Any

import pytest
from pydantic import BaseModel

from workspace.cli.vpn_core import boot_name, find_workspace_root

ROOT = find_workspace_root()
NODE = ROOT / boot_name() / "node-env" / "bin" / "node"
SCRIPTS = ROOT / "workspace" / "scripts"
POLICY = Path("workspace", "config", "opencode", "policy.json")
DB = "restart-test.db"
EXIT_BUSY = 3

FAKE_OPENCODE = """
import http from 'node:http'
import { createWriteStream, existsSync, readFileSync } from 'node:fs'
const port = Number(process.argv[process.argv.indexOf('--port') + 1])
http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1')
  const password = process.env.OPENCODE_SERVER_PASSWORD
  const login = Buffer.from(`opencode:${password}`).toString('base64')
  if (password && req.headers.authorization !== `Basic ${login}`) {
    res.statusCode = 401
    res.end()
    return
  }
  let body = {}
  if (url.pathname === '/global/event' && existsSync(process.env.FAKE_EVENT_FILE)) {
    res.setHeader('content-type', 'text/event-stream')
    res.end(`data: ${readFileSync(process.env.FAKE_EVENT_FILE, 'utf8')}\\n\\n`)
    return
  }
  if (url.pathname === '/global/health') body = { healthy: true }
  else if (url.pathname === '/agent') {
    const { permission } = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT)
    const action = existsSync(process.env.FAKE_ALLOW_FILE) ? 'allow' : permission.task
    const rule = { permission: 'task', pattern: '*', action }
    body = [{ name: 'build', permission: [rule] }]
  }
  else if (url.pathname === '/permission') body = []
  else if (url.pathname === '/question') {
    body = existsSync(process.env.FAKE_ASK_FILE) ? [{ id: 'que_1' }] : []
  }
  else if (url.pathname === '/session/status') {
    if (existsSync(process.env.FAKE_BROKEN_FILE)) res.statusCode = 500
    const inTmp = url.searchParams.get('directory') === '/tmp'
    const busy = inTmp && existsSync(process.env.FAKE_BUSY_FILE)
    body = busy ? { ses_one: { type: 'busy' } } : {}
  } else if (url.pathname === '/session' && req.method === 'POST') {
    req.pipe(createWriteStream(process.env.FAKE_CREATE_FILE))
    body = { id: 'ses_new', directory: url.searchParams.get('directory') }
  } else if (url.pathname === '/session') {
    body = [{ id: 'ses_latest' }]
  } else if (url.pathname === '/session/ses_missing') {
    res.statusCode = 404
  } else if (url.pathname.startsWith('/session/')) {
    body = { directory: '/tmp', root: process.env.WORKSPACE_ROOT }
    body.config = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT)
    body.exa = process.env.OPENCODE_ENABLE_EXA
    body.replay = process.env.AGENTCI_RUN_MOD_SESSION
    body.force = process.env.AGENTCI_RUN_MOD_FORCE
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
    event: Path

    def owner_pid(self, url: str) -> object:
        """Send a request for the session and return the PID that owns it."""
        _get(f"{url}/session/ses_one")
        return _get(f"{url}/__oc/owners")["owners"][0]["pid"]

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


def _get(url: str, method: str = "GET") -> dict[str, Any]:
    request = urllib.request.Request(url, method=method)
    with urllib.request.urlopen(request, timeout=20) as response:
        return json.loads(response.read())


def _wait(check: Callable[[], bool]) -> None:
    deadline = time.monotonic() + 20
    while not check():
        assert time.monotonic() < deadline, "condition not reached in time"
        time.sleep(0.1)


@pytest.fixture
def harness(tmp_path: Path) -> Iterator[RouterHarness]:
    script = tmp_path / "fake.mjs"
    script.write_text(FAKE_OPENCODE)
    opencode = tmp_path / "opencode"
    opencode.write_text(f'#!/bin/bash\nexec "{NODE}" "{script}" "$@"\n')
    opencode.chmod(0o755)
    old_root = tmp_path / "old-root"
    policy = old_root / POLICY
    policy.parent.mkdir(parents=True)
    policy.write_text((ROOT / POLICY).read_text())
    busy = tmp_path / "busy"
    broken = tmp_path / "broken"
    env = {
        # systemd-run looks for the user bus in XDG_RUNTIME_DIR, which is replaced here.
        "DBUS_SESSION_BUS_ADDRESS": f"unix:path=/run/user/{os.getuid()}/bus",
        **os.environ,
        "XDG_RUNTIME_DIR": str(tmp_path),
        "WORKSPACE_ROOT": str(old_root),
        "FAKE_BUSY_FILE": str(busy),
        "FAKE_BROKEN_FILE": str(broken),
        "FAKE_ALLOW_FILE": str(tmp_path / "allow"),
        "FAKE_ASK_FILE": str(tmp_path / "ask"),
        "FAKE_EVENT_FILE": str(tmp_path / "event"),
        "FAKE_CREATE_FILE": str(tmp_path / "created.json"),
    }
    result = RouterHarness(
        env=env,
        opencode=opencode,
        busy=busy,
        broken=broken,
        event=tmp_path / "event",
    )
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


@pytest.mark.parametrize("state", ["busy", "broken"])
def test_force_restarts_a_router_that_is_not_idle(
    harness: RouterHarness, state: str
) -> None:
    url = harness.helper("ensure", "--db", DB, "--opencode", str(harness.opencode))
    _get(f"{url}/session/ses_one")
    before = _get(f"{url}/__oc/owners")
    marker = harness.busy if state == "busy" else harness.broken
    marker.touch()

    harness.restart("--db", DB, "--force")

    after = _get(f"{url}/__oc/owners")
    assert after["routerPid"] != before["routerPid"]
    assert not Path(f"/proc/{before['owners'][0]['pid']}").exists()


@pytest.mark.parametrize("connected", [False, True])
def test_stop_unused_restarts_only_routers_with_clients(
    harness: RouterHarness, tmp_path: Path, connected: bool
) -> None:
    url = harness.helper("ensure", "--db", DB, "--opencode", str(harness.opencode))
    before = _get(f"{url}/__oc/owners")["routerPid"]
    registry = tmp_path / "workspace-oc-router" / "routers.json"

    if connected:
        with urllib.request.urlopen(f"{url}/global/event", timeout=20):
            harness.restart("--all", "--stop-unused")
    else:
        harness.restart("--all", "--stop-unused")

    entry = json.loads(registry.read_text())["entries"].get(DB)
    assert not Path(f"/proc/{before}").exists()
    assert (entry is not None) is connected


def test_restart_skips_the_router_it_runs_inside(harness: RouterHarness) -> None:
    command = [str(NODE), str(SCRIPTS / "oc-router-restart.mjs"), "--db", DB, "--force"]
    result = harness.opencode.with_name("result")
    lines = harness.opencode.read_text().splitlines()
    wait = f'while [ ! -e "{result}.go" ]; do sleep 0.1; done'
    run = f'({wait}; {" ".join(command)} > "{result}" 2>&1; echo "$?" >> "{result}") &'
    harness.opencode.write_text("\n".join([lines[0], run, *lines[1:]]))
    url = harness.helper("ensure", "--db", DB, "--opencode", str(harness.opencode))
    _get(f"{url}/session/status")
    before = _get(f"{url}/__oc/owners")

    result.with_name("result.go").touch()
    _wait(lambda: result.exists() and result.read_text().endswith(f"{EXIT_BUSY}\n"))

    assert "runs inside it" in result.read_text()
    assert _get(f"{url}/__oc/owners") == before


def test_router_survives_a_missing_opencode_binary(
    harness: RouterHarness, tmp_path: Path
) -> None:
    missing = tmp_path / "removed-opencode"
    url = harness.helper("ensure", "--db", DB, "--opencode", str(missing))
    before = _get(f"{url}/__oc/owners")

    with pytest.raises(urllib.error.HTTPError) as failure:
        _get(f"{url}/session/status")

    assert failure.value.code == HTTPStatus.SERVICE_UNAVAILABLE
    assert _get(f"{url}/__oc/owners") == before
    log = tmp_path / "workspace-oc-router" / f"router-{DB}.log"
    assert f"cannot start {missing}" in log.read_text()


@pytest.mark.parametrize(("busy", "replaced"), [(False, True), (True, False)])
def test_abort_during_first_load_replaces_an_idle_owner(
    harness: RouterHarness, busy: bool, replaced: bool
) -> None:
    url = harness.helper("ensure", "--db", DB, "--opencode", str(harness.opencode))
    before = harness.owner_pid(url)
    if busy:
        harness.busy.touch()

    _get(f"{url}/session/ses_one/prompt_async", "POST")
    _get(f"{url}/session/ses_one/abort", "POST")

    assert (harness.owner_pid(url) != before) is replaced


def test_abort_after_a_model_step_keeps_the_owner(
    harness: RouterHarness, tmp_path: Path
) -> None:
    step = {"part": {"type": "step-start"}}
    harness.event.write_text(
        json.dumps({"payload": {"type": "message.part.updated", "properties": step}})
    )
    url = harness.helper("ensure", "--db", DB, "--opencode", str(harness.opencode))
    before = harness.owner_pid(url)
    saved = tmp_path / "workspace-oc-router" / f"{DB}.owners.json"
    _wait(lambda: json.loads(saved.read_text())["owners"]["ses_one"]["turnStarted"])

    _get(f"{url}/session/ses_one/abort", "POST")

    assert harness.owner_pid(url) == before


def test_reported_broken_load_replaces_the_owner(harness: RouterHarness) -> None:
    url = harness.helper("ensure", "--db", DB, "--opencode", str(harness.opencode))
    before = harness.owner_pid(url)
    message = "Error: All fibers interrupted without error\n    at Eg"
    error = {"error": {"name": "UnknownError", "data": {"message": message}}}
    harness.event.write_text(
        json.dumps({"payload": {"type": "session.error", "properties": error}})
    )

    _wait(lambda: _get(f"{url}/__oc/owners")["owners"] == [])
    harness.event.unlink()

    assert harness.owner_pid(url) != before


@pytest.mark.parametrize(
    "inherited",
    [
        None,
        {"subagent_depth": 3, "permission": {"task": "allow", "edit": "ask"}},
        {"permission": "allow", "agent": {"general": {"disable": False}}},
    ],
)
def test_policy_beats_the_environment_that_started_the_router(
    harness: RouterHarness, inherited: dict[str, Any] | None
) -> None:
    for name in ("OPENCODE_CONFIG_CONTENT", "OPENCODE_ENABLE_EXA"):
        harness.env.pop(name, None)
    if inherited:
        harness.env["OPENCODE_CONFIG_CONTENT"] = json.dumps(inherited)
    url = harness.helper("ensure", "--db", DB, "--opencode", str(harness.opencode))

    owner = _get(f"{url}/session/ses_one")

    config = owner["config"]
    assert config["subagent_depth"] == 0
    assert list(config["permission"].items())[-1] == ("task", "deny")
    assert config["agent"]["general"]["disable"] is True
    assert owner["exa"] == "1"
    if inherited and "edit" in inherited["permission"]:
        assert config["permission"]["edit"] == "ask"


def test_server_that_breaks_the_policy_is_not_used(
    harness: RouterHarness, tmp_path: Path
) -> None:
    (tmp_path / "allow").touch()
    url = harness.helper("ensure", "--db", DB, "--opencode", str(harness.opencode))

    with pytest.raises(urllib.error.HTTPError) as failure:
        _get(f"{url}/session/ses_one")

    assert failure.value.code == HTTPStatus.SERVICE_UNAVAILABLE
    assert _get(f"{url}/__oc/owners")["owners"] == []
    log = tmp_path / "workspace-oc-router" / f"router-{DB}.log"
    assert "policy forbids subagents" in log.read_text()


@pytest.mark.parametrize(("busy", "replaced"), [(False, True), (True, False)])
def test_changed_policy_replaces_an_idle_owner_at_the_next_prompt(
    harness: RouterHarness, busy: bool, replaced: bool
) -> None:
    url = harness.helper("ensure", "--db", DB, "--opencode", str(harness.opencode))
    before = harness.owner_pid(url)
    policy = Path(harness.env["WORKSPACE_ROOT"]) / POLICY
    content = json.loads(policy.read_text())
    content["subagents"]["enabled"] = True
    policy.write_text(json.dumps(content))
    if busy:
        harness.busy.touch()

    assert harness.owner_pid(url) == before, "a read must not replace the owner"
    _get(f"{url}/session/ses_one/prompt_async", "POST")

    assert (harness.owner_pid(url) != before) is replaced
    task = _get(f"{url}/session/ses_one")["config"]["permission"]["task"]
    assert task == ("allow" if replaced else "deny")


@pytest.mark.parametrize("content", [None, "{}", "not json"])
def test_router_does_not_start_without_a_valid_policy(
    harness: RouterHarness, content: str | None
) -> None:
    policy = Path(harness.env["WORKSPACE_ROOT"]) / POLICY
    policy.unlink()
    if content is not None:
        policy.write_text(content)

    with pytest.raises(subprocess.CalledProcessError):
        harness.helper("ensure", "--db", DB, "--opencode", str(harness.opencode))


def test_dry_run_changes_nothing(harness: RouterHarness) -> None:
    url = harness.helper("ensure", "--db", DB, "--opencode", str(harness.opencode))
    _get(f"{url}/session/status")  # waits for the control server to start
    before = _get(f"{url}/__oc/owners")

    output = harness.restart("--all", "--dry-run")

    assert f"{DB}: selected" in output
    assert _get(f"{url}/__oc/owners") == before
