"""Deployment contract for the OpenCode todo timer and its terminal list."""

from __future__ import annotations

import json
import os
import subprocess
from pathlib import Path
from typing import Any

import pytest

from tests.integration.oc_config_test_helpers import WORKSPACE_ROOT

pytestmark = pytest.mark.integration

INSTALLER = WORKSPACE_ROOT / "workspace" / "scripts" / "install-todo-timer"
OTHER_PLUGIN = "/plugins/other-tui.js"


def _run(config: Path, command: str) -> None:
    subprocess.run(
        ["bash", str(INSTALLER), command],
        cwd=WORKSPACE_ROOT,
        env={**os.environ, "XDG_CONFIG_HOME": str(config)},
        check=True,
        timeout=300,
    )


def _tui_config(config: Path) -> dict[str, Any]:
    return json.loads((config / "opencode" / "tui.json").read_text())


def test_terminal_list_replaces_the_builtin_one_until_uninstall(
    tmp_path: Path,
) -> None:
    root = tmp_path / "opencode"
    root.mkdir()
    before = {
        "plugin": [OTHER_PLUGIN],
        "plugin_enabled": {"internal:sidebar-lsp": False},
    }
    (root / "tui.json").write_text(json.dumps(before))

    _run(tmp_path, "install")
    release = (root / "plugins" / ".todo-timer" / "current").resolve()
    _run(tmp_path, "install")
    _run(tmp_path, "verify")

    link = root / "tui-plugins" / "todo-timer-tui.js"
    assert link.resolve() == release / "tui.js", "the same build is the same release"
    assert _tui_config(tmp_path) == {
        "plugin": [OTHER_PLUGIN, str(link)],
        "plugin_enabled": {
            "internal:sidebar-lsp": False,
            "internal:sidebar-todo": False,
        },
    }

    _run(tmp_path, "uninstall")

    assert _tui_config(tmp_path) == before
    assert not link.is_symlink()


def test_verify_fails_while_the_builtin_list_is_still_on(tmp_path: Path) -> None:
    _run(tmp_path, "install")
    file = tmp_path / "opencode" / "tui.json"
    content = _tui_config(tmp_path)
    del content["plugin_enabled"]
    file.write_text(json.dumps(content))

    with pytest.raises(subprocess.CalledProcessError):
        _run(tmp_path, "verify")
