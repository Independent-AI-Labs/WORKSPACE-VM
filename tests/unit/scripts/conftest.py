"""Shared fixtures for the oc wrapper tests."""

from __future__ import annotations

import json
import os
import subprocess
from collections.abc import Iterator
from pathlib import Path

import pytest

from workspace.cli.vpn_core import boot_name, find_workspace_root


@pytest.fixture
def stop_routers(tmp_path: Path) -> Iterator[None]:
    """Stop the detached routers that the wrapper started for this test."""
    yield
    runtime = tmp_path / "runtime"
    registry = runtime / "workspace-oc-router" / "routers.json"
    if not registry.exists():
        return
    root = find_workspace_root()
    node = root / boot_name() / "node-env" / "bin" / "node"
    helper = root / "workspace" / "scripts" / "oc-session-router.mjs"
    for db in json.loads(registry.read_text())["entries"]:
        subprocess.check_call(
            [str(node), str(helper), "stop", "--db", db],
            env={**os.environ, "XDG_RUNTIME_DIR": str(runtime)},
        )
