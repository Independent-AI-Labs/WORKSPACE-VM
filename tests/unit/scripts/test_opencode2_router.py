"""Live tests for the OpenCode 2.x router and local plugin loading."""

from __future__ import annotations

import json
import os
import signal
import time
import urllib.request
from pathlib import Path

import pytest

from workspace.cli.process import run_result

ROOT = Path(__file__).resolve().parents[3]
NODE = ROOT / ".boot-linux" / "bin" / "node"
RESOLVE = ROOT / "workspace" / "opencode2" / "runtime" / "resolve-binary.mjs"
ROUTER = ROOT / "workspace" / "opencode2" / "router" / "oc2-router.mjs"
OC2 = ROOT / "workspace" / "scripts" / "bin" / "oc2"


def _binary(tmp_path: Path) -> Path:
    result = run_result(
        [str(NODE), str(RESOLVE)],
        env={**os.environ, "OC2_HOME": str(tmp_path / "oc2home")},
        text=True,
        capture_output=True,
    )
    if result.returncode != 0:
        pytest.skip(f"OpenCode 2 runtime not installed: {result.stderr.strip()}")
    return Path(result.stdout.strip())


def test_router_ensure_health_and_control_session_list(tmp_path: Path) -> None:
    binary = _binary(tmp_path)
    home = tmp_path / "oc2home"
    run_dir = home / "run"
    run_dir.mkdir(parents=True)
    password = run_dir / "server-password"
    password.write_text("router-test-pass\n", encoding="utf-8")
    password.chmod(0o600)
    ensure = run_result(
        [
            str(NODE),
            str(ROUTER),
            "ensure",
            "--db",
            "router.db",
            "--binary",
            str(binary),
            "--oc2-home",
            str(home),
        ],
        env={**os.environ, "WORKSPACE_ROOT": str(ROOT)},
        text=True,
        capture_output=True,
    )
    assert ensure.returncode == 0, ensure.stderr
    url = ensure.stdout.strip()
    registry = json.loads(
        (run_dir / "router" / "routers.json").read_text(encoding="utf-8")
    )
    pid = registry["router.db"]["pid"]
    try:
        health = json.loads(
            urllib.request.urlopen(f"{url}/global/health", timeout=10).read()
        )
        assert health == {"healthy": True}
        owners = json.loads(
            urllib.request.urlopen(f"{url}/__oc2/owners", timeout=10).read()
        )
        assert owners["db"] == "router.db"
        sessions = json.loads(
            urllib.request.urlopen(f"{url}/api/session", timeout=20).read()
        )
        assert "data" in sessions
        again = run_result(
            [
                str(NODE),
                str(ROUTER),
                "ensure",
                "--db",
                "router.db",
                "--binary",
                str(binary),
                "--oc2-home",
                str(home),
            ],
            text=True,
            capture_output=True,
        )
        assert again.returncode == 0
        assert again.stdout.strip() == url
    finally:
        os.kill(pid, signal.SIGTERM)
        deadline = time.time() + 5
        while Path(f"/proc/{pid}").exists() and time.time() < deadline:
            time.sleep(0.1)


def test_installed_local_plugin_loads_in_v2_server(tmp_path: Path) -> None:
    binary = _binary(tmp_path)
    home = tmp_path / "oc2home"
    env = {
        **os.environ,
        "OC2_HOME": str(home),
        "OC2_SKIP_BUILD": "1",
        "HOME": str(tmp_path / "home"),
    }
    install = run_result(
        [
            "bash",
            str(ROOT / "workspace" / "scripts" / "install-oc2-todo-timer"),
            "install",
        ],
        env=env,
        text=True,
        capture_output=True,
    )
    assert install.returncode == 0, install.stderr
    config = home / "config" / "opencode" / "opencode.jsonc"
    assert "todo-timer" in config.read_text(encoding="utf-8")
    link = home / "config" / "opencode" / "plugins" / "todo-timer"
    assert link.is_symlink()
    release = home / "state" / "plugins" / "todo-timer" / "releases"
    entries = list(release.glob("*/index.js"))
    assert entries
    run_env = {
        **os.environ,
        "OC2_HOME": str(home),
        "OC2_BINARY": str(binary),
        "WORKSPACE_ROOT": str(ROOT),
        "HOME": str(tmp_path / "home"),
    }
    for key in ("OPENCODE_DB", "OPENCODE_CONFIG_DIR", "OPENCODE_PASSWORD"):
        run_env.pop(key, None)
    project = tmp_path / "project"
    project.mkdir()
    run_env["OPENCODE_PASSWORD"] = "plugin-test-pass"
    (home / "run").mkdir(exist_ok=True)
    (home / "run" / "server-password").write_text(
        "plugin-test-pass\n", encoding="utf-8"
    )
    args = ["--db", "plugins.db", "--binary", str(binary), "--oc2-home", str(home)]
    ensure = run_result(
        [str(NODE), str(ROUTER), "ensure", *args],
        cwd=project,
        env=run_env,
        text=True,
        capture_output=True,
    )
    assert ensure.returncode == 0, ensure.stderr
    registry = json.loads(
        (home / "run" / "router" / "routers.json").read_text(encoding="utf-8")
    )
    try:
        reply = urllib.request.urlopen(
            f"{ensure.stdout.strip()}/api/plugin", timeout=30
        ).read()
        assert "workspace-oc2-todo-timer" in reply.decode(), reply
    finally:
        os.kill(registry["plugins.db"]["pid"], signal.SIGTERM)
