"""Pytest configuration for unit tests.

Handles path setup so test files can import from scripts/ and other modules.
"""

import sys
from pathlib import Path

import pytest


def _find_project_root() -> Path:
    """Find project root by looking for pyproject.toml or .git marker."""
    current = Path(__file__).resolve()
    while current != current.parent:
        if (current / "pyproject.toml").exists() or (current / ".git").exists():
            return current
        current = current.parent
    return Path(__file__).resolve().parent


# Add project paths for imports
_root_dir = _find_project_root()
_scripts_dir = _root_dir / "workspace" / "scripts"

# Insert at beginning of path so our modules take precedence
if str(_scripts_dir) not in sys.path:
    sys.path.insert(0, str(_scripts_dir))
if str(_root_dir) not in sys.path:
    sys.path.insert(0, str(_root_dir))


@pytest.fixture(autouse=True)
def _isolate_vm_store(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Point every imported ``_VMS_DIR`` at a temp dir.

    Modules bind ``_VMS_DIR`` by name at import (``WS_VM_DIR`` or ``.vms``),
    so a test that patches only some of them would create fake VMs in the
    real store. Tests may still patch their own dir on top of this.
    """
    store = tmp_path / "_vm_store"
    store.mkdir()
    for name, module in list(sys.modules.items()):
        if name.startswith("workspace.cli") and hasattr(module, "_VMS_DIR"):
            monkeypatch.setattr(module, "_VMS_DIR", store)


VM_MANDATORY_REPO_DIRS = ("WORKSPACE-CI", "WORKSPACE-DATAOPS", "WORKSPACE-GUARD")


@pytest.fixture
def vm_host_root(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    """Fake host checkout holding only the mandatory repos (.git/HEAD).

    VM create/rebuild stage repos from the host; tests must not depend on
    what happens to be checked out on the machine running them.
    """
    root = tmp_path / "host"
    for name in VM_MANDATORY_REPO_DIRS:
        git = root / "projects" / name / ".git"
        git.mkdir(parents=True)
        (git / "HEAD").write_text("ref: refs/heads/main\n")
    for module in ("workspace.cli.vm_build", "workspace.cli.vm_manager"):
        monkeypatch.setattr(f"{module}.find_workspace_root", lambda: root)
    return root
