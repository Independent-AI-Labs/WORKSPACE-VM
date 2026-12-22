"""Deployment contract for the single OpenCode moderator plugin."""

from __future__ import annotations

import os
import subprocess
from pathlib import Path

import pytest

from tests.integration.oc_config_test_helpers import WORKSPACE_ROOT

pytestmark = pytest.mark.integration

MODERATOR_CONFIG = WORKSPACE_ROOT / "workspace" / "config" / "opencode" / "moderator"


def test_legacy_agentci_tree_is_gone():
    assert not (WORKSPACE_ROOT / "workspace" / "agentci").exists()
    assert not (WORKSPACE_ROOT / "workspace" / "scripts" / "install-agentci").exists()


def test_moderator_installer_owns_the_single_plugin():
    installer = (
        WORKSPACE_ROOT / "workspace" / "scripts" / "install-moderator"
    ).read_text(encoding="utf-8")
    assert "assert_no_agentci" in installer
    assert "options.json" in installer
    assert "userNote" in installer
    assert 'TUI_LINK="${TUI_DIR}/moderator-tui.js"' in installer
    assert 'OLD_TUI_LINK="${PLUGIN_DIR}/moderator-tui.js"' in installer
    assert '"$OLD_TUI_LINK" remove' in installer


def test_moderator_user_note_exists():
    note = MODERATOR_CONFIG / "user-note.md"
    assert note.is_file()
    assert note.read_text(encoding="utf-8").strip().startswith("SYSTEM INSTRUCTION:")


def test_installer_registry_installs_only_the_moderator():
    aux = (WORKSPACE_ROOT / "workspace" / "config" / "install-aux.yaml").read_text(
        encoding="utf-8"
    )
    assert "action: install-moderator" in aux
    assert "action: install-agentci" not in aux


def test_makefile_has_no_agentci_targets():
    makefile = (WORKSPACE_ROOT / "Makefile").read_text(encoding="utf-8")
    assert "install-agentci" not in makefile
    assert "install-moderator" in makefile


def test_installer_refuses_a_legacy_agentci_entry(tmp_path: Path):
    plugins = tmp_path / "opencode" / "plugins"
    plugins.mkdir(parents=True)
    (plugins / "agentci.js").write_text("", encoding="utf-8")
    environment = dict(os.environ)
    environment["XDG_CONFIG_HOME"] = str(tmp_path)
    with pytest.raises(subprocess.CalledProcessError) as raised:
        subprocess.run(
            [
                "bash",
                str(WORKSPACE_ROOT / "workspace" / "scripts" / "install-moderator"),
                "install",
            ],
            cwd=WORKSPACE_ROOT,
            env=environment,
            capture_output=True,
            text=True,
            check=True,
        )
    result = raised.value
    assert result.returncode == 1
    assert "old AgentCI plugin is installed" in result.stderr
    assert (plugins / "agentci.js").exists()
