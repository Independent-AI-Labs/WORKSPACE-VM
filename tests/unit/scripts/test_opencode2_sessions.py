"""Live tests for oc2 session servers, thinking effort, and moderation replay."""

from __future__ import annotations

import base64
import json
import os
import signal
import subprocess
import threading
import time
import urllib.error
import urllib.request
from collections.abc import Callable, Iterator
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

import pytest
from pydantic import BaseModel, ConfigDict

from workspace.cli.process import run_result

ROOT = Path(__file__).resolve().parents[3]
NODE = ROOT / ".boot-linux" / "bin" / "node"
RESOLVE = ROOT / "workspace" / "opencode2" / "runtime" / "resolve-binary.mjs"
ROUTER = ROOT / "workspace" / "opencode2" / "router" / "oc2-router.mjs"
EFFORT = ROOT / "workspace" / "opencode2" / "router" / "oc2-effort.mjs"
MODERATOR = ROOT / "workspace" / "opencode2" / "moderator" / "dist" / "cli.js"
OC2 = ROOT / "workspace" / "scripts" / "bin" / "oc2"
DB = "sessions.db"
PASSWORD = "session-test-pass"
Json = dict[str, Any]


class ModelEndpoint(ThreadingHTTPServer):
    """OpenAI-compatible endpoint that records requests and can hold replies."""

    daemon_threads = True

    def __init__(self) -> None:
        super().__init__(("127.0.0.1", 0), ModelHandler)
        self.requests: list[Json] = []
        self.reply = "done"
        self.gate = threading.Event()
        self.gate.set()


class ModelHandler(BaseHTTPRequestHandler):
    server: ModelEndpoint

    def do_POST(self) -> None:
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        self.server.requests.append(body)
        self.server.gate.wait(60)
        delta = {"role": "assistant", "content": self.server.reply}
        base = {
            "id": "c1",
            "object": "chat.completion.chunk",
            "created": 1,
            "model": "one",
        }
        usage = {"prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2}
        chunks = [
            {**base, "choices": [{"index": 0, "delta": delta, "finish_reason": None}]},
            {
                **base,
                "choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}],
                "usage": usage,
            },
        ]
        payload = (
            "".join(f"data: {json.dumps(chunk)}\n\n" for chunk in chunks)
            + "data: [DONE]\n\n"
        )
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        self.wfile.write(payload.encode())

    def log_message(self, *_args: object) -> None:
        """Keep test output quiet."""


class Stack(BaseModel):
    """A running router with its isolated home and local model."""

    model_config = ConfigDict(arbitrary_types_allowed=True)

    home: Path
    binary: Path
    project: Path
    endpoint: ModelEndpoint
    env: dict[str, str]
    url: str = ""
    pids: set[int] = set()

    def ensure_command(self) -> list[str]:
        args = ["--db", DB, "--binary", str(self.binary), "--oc2-home", str(self.home)]
        return [str(NODE), str(ROUTER), "ensure", *args]

    def start(self) -> None:
        result = self.run(self.ensure_command())
        assert result.returncode == 0, result.stderr
        self.url = result.stdout.strip()
        self.remember_router()

    def remember_router(self) -> None:
        registry = json.loads(
            (self.home / "run/router/routers.json").read_text(encoding="utf-8")
        )
        self.pids.add(registry[DB]["pid"])

    def run(self, command: list[str]) -> subprocess.CompletedProcess[str]:
        return run_result(
            command,
            cwd=self.project,
            env=self.env,
            text=True,
            capture_output=True,
            timeout=90,
        )

    def api(self, method: str, path: str, body: object = None) -> Json:
        data = None if body is None else json.dumps(body).encode()
        headers = {"Content-Type": "application/json"}
        request = urllib.request.Request(
            self.url + path, data=data, method=method, headers=headers
        )
        with urllib.request.urlopen(request, timeout=30) as response:
            text = response.read()
        return json.loads(text) if text else {}

    def new_session(self) -> str:
        created = self.api(
            "POST", "/api/session", {"location": {"directory": str(self.project)}}
        )
        return created["data"]["id"]

    def owners(self) -> dict[str, Json]:
        return {
            item["sessionID"]: item
            for item in self.api("GET", "/__oc2/owners")["owners"]
        }


def _wait(check: Callable[[], object], seconds: float = 30) -> None:
    deadline = time.time() + seconds
    while not check():
        assert time.time() < deadline, "condition not reached in time"
        time.sleep(0.1)


def _alive(pid: int) -> bool:
    return Path(f"/proc/{pid}").exists()


@pytest.fixture
def stack(tmp_path: Path) -> Iterator[Stack]:
    resolved = run_result([str(NODE), str(RESOLVE)], text=True, capture_output=True)
    if resolved.returncode != 0:
        pytest.skip(f"OpenCode 2 runtime not installed: {resolved.stderr.strip()}")
    home = tmp_path / "oc2home"
    project = tmp_path / "project"
    config_dir = home / "config" / "opencode"
    for path in (project, config_dir, home / "run"):
        path.mkdir(parents=True)
    home.chmod(0o700)
    (home / "run" / "server-password").write_text(f"{PASSWORD}\n", encoding="utf-8")
    model = ModelEndpoint()
    threading.Thread(target=model.serve_forever, daemon=True).start()
    variants = {"low": {"reasoningEffort": "low"}, "high": {"reasoningEffort": "high"}}
    provider = {
        "name": "Local",
        "npm": "@ai-sdk/openai-compatible",
        "options": {
            "baseURL": f"http://127.0.0.1:{model.server_port}/v1",
            "apiKey": "x",
        },
        "models": {
            "one": {
                "name": "One",
                "limit": {"context": 100000, "output": 1000},
                "variants": variants,
            }
        },
    }
    config = {"model": "local/one", "provider": {"local": provider}}
    (config_dir / "opencode.jsonc").write_text(json.dumps(config), encoding="utf-8")
    env = {
        key: value
        for key, value in os.environ.items()
        if not key.startswith(("OPENCODE", "OC2_", "OC_"))
    }
    env |= {
        "WORKSPACE_ROOT": str(ROOT),
        "HOME": str(tmp_path / "home"),
        "OC2_HOME": str(home),
        "OC2_BINARY": resolved.stdout.strip(),
        "OPENCODE_PASSWORD": PASSWORD,
        "PATH": f"{NODE.parent}:{env['PATH']}",
        "OC2_OWNER_IDLE_MS": "1500",
        "OC2_OWNER_MIN_LIFETIME_MS": "1000",
        "OC2_OWNER_REAP_INTERVAL_MS": "300",
    }
    built = Stack(
        home=home,
        binary=Path(resolved.stdout.strip()),
        project=project,
        endpoint=model,
        env=env,
    )
    yield built
    model.gate.set()
    for pid in built.pids:
        if _alive(pid):
            os.kill(pid, signal.SIGTERM)
    _wait(lambda: not any(_alive(pid) for pid in built.pids))
    model.shutdown()


def test_concurrent_starts_share_one_router(stack: Stack) -> None:
    options = {
        "env": stack.env,
        "text": True,
        "stdout": subprocess.PIPE,
        "stderr": subprocess.PIPE,
    }
    starts = [subprocess.Popen(stack.ensure_command(), **options) for _ in range(6)]
    results = [process.communicate(timeout=90) for process in starts]
    stack.remember_router()
    assert [process.returncode for process in starts] == [0] * 6, results
    assert len({out.strip() for out, _ in results}) == 1
    needle = str(stack.home).encode()
    commands = [
        path.read_bytes()
        for path in Path("/proc").glob("[0-9]*/cmdline")
        if os.access(path, os.R_OK)
    ]
    assert (
        sum(
            b"\0serve\0" in line and b"oc2-router.mjs" in line and needle in line
            for line in commands
        )
        == 1
    )


def test_idle_owner_stops_and_busy_owner_stays(stack: Stack) -> None:
    stack.start()
    session = stack.new_session()
    stack.endpoint.gate.clear()
    stack.api("POST", f"/api/session/{session}/prompt", {"text": "hello"})
    _wait(lambda: stack.endpoint.requests)
    owner = stack.owners()[session]
    assert owner["directory"] == str(stack.project)
    assert session in stack.api("GET", "/api/session/active")["data"]
    time.sleep(4)
    assert stack.owners()[session]["pid"] == owner["pid"]
    stack.endpoint.gate.set()
    _wait(lambda: session not in stack.owners())
    _wait(lambda: not _alive(owner["pid"]))
    messages = stack.api("GET", f"/api/session/{session}/message")
    assert "done" in json.dumps(messages)
    assert session not in stack.owners(), "a read must not start an owner"
    stack.api("POST", f"/api/session/{session}/prompt", {"text": "again"})
    assert stack.owners()[session]["pid"] != owner["pid"]


def _subagent_effects(stack: Stack, port: int) -> dict[str, str]:
    """Ask a live server which agents may start subagents. The last rule wins."""
    credentials = base64.b64encode(f"opencode:{PASSWORD}".encode()).decode()
    request = urllib.request.Request(
        f"http://127.0.0.1:{port}/api/agent?location[directory]={stack.project}",
        headers={"Authorization": f"Basic {credentials}"},
    )
    with urllib.request.urlopen(request, timeout=30) as response:
        agents = json.loads(response.read())["data"]
    return {
        agent["id"]: [
            rule["effect"]
            for rule in agent["permissions"]
            if rule["action"] in ("subagent", "*") and rule["resource"] == "*"
        ][-1]
        for agent in agents
    }


def test_policy_beats_the_environment_that_started_the_router(stack: Stack) -> None:
    allow = {"action": "subagent", "resource": "*", "effect": "allow"}
    stack.env["OPENCODE_CONFIG_CONTENT"] = json.dumps({"permissions": [allow]})
    stack.start()
    session = stack.new_session()
    stack.api("POST", f"/api/session/{session}/prompt", {"text": "hello"})

    effects = _subagent_effects(stack, stack.owners()[session]["port"])

    assert effects["build"] == "deny"
    assert set(effects.values()) == {"deny"}
    assert not {"explore", "general"} & set(effects)


def test_server_that_breaks_the_policy_is_not_used(stack: Stack) -> None:
    allow = {"action": "subagent", "resource": "*", "effect": "allow"}
    (stack.project / "opencode.json").write_text(
        json.dumps({"agents": {"build": {"permissions": [allow]}}}), encoding="utf-8"
    )
    # The policy check gives up after 20 seconds, so the request must wait longer.
    stack.env["OC2_ROUTER_START_WAIT_MS"] = "29000"
    stack.start()
    session = stack.new_session()

    with pytest.raises(urllib.error.HTTPError) as failure:
        stack.api("POST", f"/api/session/{session}/prompt", {"text": "hello"})

    assert "policy forbids subagents" in failure.value.read().decode()
    assert stack.owners() == {}
    assert stack.endpoint.requests == []


def test_changed_policy_replaces_the_idle_owner(stack: Stack, tmp_path: Path) -> None:
    name = Path("workspace", "config", "opencode", "policy.json")
    policy = tmp_path / "root" / name
    policy.parent.mkdir(parents=True)
    content = json.loads((ROOT / name).read_text(encoding="utf-8"))
    policy.write_text(json.dumps(content), encoding="utf-8")
    stack.env |= {
        "WORKSPACE_ROOT": str(tmp_path / "root"),
        "OC2_OWNER_IDLE_MS": "600000",
    }
    stack.start()
    session = stack.new_session()
    stack.api("POST", f"/api/session/{session}/prompt", {"text": "hello"})
    _wait(lambda: not stack.api("GET", "/api/session/active")["data"])
    before = stack.owners()[session]

    content["subagents"]["enabled"] = True
    policy.write_text(json.dumps(content), encoding="utf-8")
    stack.api("POST", f"/api/session/{session}/prompt", {"text": "again"})

    after = stack.owners()[session]
    assert after["pid"] != before["pid"]
    assert _subagent_effects(stack, after["port"])["build"] == "allow"


def test_client_stream_receives_owner_events(stack: Stack) -> None:
    stack.start()
    session = stack.new_session()
    with urllib.request.urlopen(f"{stack.url}/api/event", timeout=30) as stream:
        stack.api("POST", f"/api/session/{session}/prompt", {"text": "hello"})
        types: list[str] = []
        while "session.execution.succeeded" not in types:
            line = stream.readline().decode()
            if line.startswith("data:"):
                types.append(json.loads(line[5:])["type"])
    assert types.count("server.connected") == 1
    assert "session.execution.started" in types


def test_effort_reaches_the_model(stack: Stack) -> None:
    stack.start()
    base = ["--url", stack.url, "--directory", str(stack.project)]
    chosen = stack.run([str(NODE), str(EFFORT), "model", *base, "--effort", "high"])
    assert chosen.stdout.strip() == "local/one#high", chosen.stderr
    lowest = stack.run([str(NODE), str(EFFORT), "model", *base, "--effort", "max"])
    assert lowest.stdout.strip() == "local/one#low", lowest.stderr
    created = stack.run([str(NODE), str(EFFORT), "session", *base, "--effort", "high"])
    session = created.stdout.strip()
    assert (
        stack.api("GET", f"/api/session/{session}")["data"]["model"]["variant"]
        == "high"
    ), created.stderr
    resumed = stack.run(
        [
            str(NODE),
            str(EFFORT),
            "session",
            *base,
            "--effort",
            "low",
            "--session",
            session,
        ]
    )
    assert resumed.stdout.strip() == session, resumed.stderr
    assert (
        stack.api("GET", f"/api/session/{session}")["data"]["model"]["variant"] == "low"
    )
    stack.env["OC_THINKING_EFFORT"] = "high"
    ran = stack.run([str(OC2), "--db", DB, "say hello"])
    assert ran.returncode == 0, ran.stderr
    assert "done" in ran.stdout
    assert any(
        item.get("reasoning_effort") == "high" for item in stack.endpoint.requests
    )


def test_run_mod_replays_without_asking_the_model(stack: Stack) -> None:
    if not MODERATOR.exists():
        pytest.skip("moderator is not built; run make test-opencode2")
    stack.start()
    session = stack.new_session()
    command = [str(NODE), str(MODERATOR), "replay", stack.url, DB, session]
    missing = stack.run(command)
    assert missing.returncode == 1
    assert "no saved moderation decision" in missing.stderr
    set_models = stack.run([str(NODE), str(MODERATOR), "models", "set", "local/one"])
    assert set_models.returncode == 0, set_models.stderr
    judge = [str(NODE), str(MODERATOR), "judge", stack.url, DB, session]
    empty = stack.run(judge)
    assert empty.returncode == 1
    assert "no response to judge" in empty.stderr
    stack.api("POST", f"/api/session/{session}/prompt", {"text": "fix the parser"})
    _wait(lambda: session not in stack.owners() and stack.endpoint.requests)
    before = len(stack.endpoint.requests)
    stack.endpoint.reply = '{"decision":"stop","reason":"goal reached"}'
    judged = stack.run(judge)
    assert judged.returncode == 0, judged.stderr
    asked = len(stack.endpoint.requests)
    assert asked == before + 1
    state = json.dumps(stack.endpoint.requests[-1]["messages"])
    assert "latest response (judge this):\\ndone" in state
    assert "User requests (oldest first):\\n- fix the parser" in state
    assert f"Working directory: {stack.project}" in state
    replayed = stack.run(command)
    assert replayed.stdout.strip() == "replay: stop", replayed.stderr
    time.sleep(1)
    assert len(stack.endpoint.requests) == asked, (
        "a stop verdict must neither ask nor start the model"
    )
    audit = _audit(stack, session)
    assert [item["reason"] for item in audit] == [
        "goal reached",
        "replay: goal reached",
    ]
    record = stack.home / "state/opencode/moderator/replay" / DB / f"{session}.json"
    saved = json.loads(record.read_text(encoding="utf-8"))
    saved |= {"decision": "continue", "text": "Automated Moderation: keep going"}
    record.write_text(json.dumps(saved), encoding="utf-8")
    assert stack.run(command).stdout.strip() == "replay: continue"
    _wait(lambda: len(stack.endpoint.requests) > asked)
    assert "keep going" in json.dumps(stack.endpoint.requests[-1])


def _audit(stack: Stack, session: str) -> list[Json]:
    path = stack.home / "state/opencode/moderator/audit" / DB / f"{session}.jsonl"
    return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines()]


def test_wrapper_opens_the_tui_on_a_prepared_session(stack: Stack) -> None:
    stack.start()
    client = stack.home.parent / "client"
    client.write_text('#!/bin/bash\nprintf "%s\\n" "$@"\n', encoding="utf-8")
    client.chmod(0o755)
    stack.env |= {"OC2_BINARY": str(client), "OC_THINKING_EFFORT": "high"}
    opened = stack.run([str(OC2), "--db", DB, "--agent", "plan"])
    args = opened.stdout.split()
    assert args[:3] == ["--server", stack.url, "--session"], opened.stderr
    info = stack.api("GET", f"/api/session/{args[3]}")["data"]
    assert info["model"]["variant"] == "high"
    assert info["agent"] == "plan"
    assert info["location"]["directory"] == str(stack.project)
    resumed = stack.run([str(OC2), "--db", DB, "--continue"])
    assert resumed.stdout.split() == args, resumed.stderr
    missing = stack.run([str(OC2), "--db", DB, "--run-mod", args[3]])
    assert missing.returncode == 1
    assert "no saved moderation decision" in missing.stderr
    record = stack.home / "state/opencode/moderator/replay" / DB / f"{args[3]}.json"
    record.parent.mkdir(parents=True)
    saved = {"schemaVersion": 2, "sessionID": args[3], "decision": "stop"}
    saved |= {"reason": "done", "selector": None, "text": "Automated Moderation: done"}
    record.write_text(json.dumps(saved), encoding="utf-8")
    replayed = stack.run([str(OC2), "--db", DB, "--run-mod", args[3]])
    assert replayed.returncode == 0, replayed.stderr
    assert "replay: stop" in replayed.stderr
    assert replayed.stdout.split() == args
    assert not stack.endpoint.requests
