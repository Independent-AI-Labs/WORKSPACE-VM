"""Unit tests for `vm catalog`."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from workspace.cli import vm_catalog
from workspace.cli.vm_catalog import CatalogDefaultsError, build_catalog, print_catalog
from workspace.cli.vm_main import main


def _root_with(tmp_path: Path, dirs: list[str]) -> Path:
    for directory in dirs:
        git = tmp_path / directory / ".git"
        git.mkdir(parents=True)
        (git / "HEAD").write_text("ref: refs/heads/main\n")
    return tmp_path


def test_catalog_sections(tmp_path: Path) -> None:
    root = _root_with(tmp_path, ["projects/WORKSPACE-CI"])
    cat = build_catalog(root)
    assert set(cat) == {"groups", "tools", "repos", "aux", "default_components"}
    tools = {t["name"]: t for t in cat["tools"]}
    assert "uv" in tools
    assert tools["browser"]["group"] == "Browser & Device Automation"
    assert tools["opencode"]["needs"] == ["node"]
    assert tools["uv"]["needs"] == []
    assert "Workspace Repositories" not in cat["groups"]
    assert not any(t["name"].startswith("workspace-") for t in cat["tools"])


def test_catalog_repos_flags(tmp_path: Path) -> None:
    root = _root_with(tmp_path, ["projects/WORKSPACE-CI"])
    repos = {r["id"]: r for r in build_catalog(root)["repos"]}
    assert repos["workspace-ci"]["mandatory"] is True
    assert repos["workspace-ci"]["present_on_host"] is True
    assert repos["workspace-guard"]["present_on_host"] is False
    assert repos["workspace-portal"]["mandatory"] is False
    assert repos["workspace-browser"]["implied_by"] == ["browser"]
    assert repos["workspace-ci"]["directory"] == "projects/WORKSPACE-CI"


def test_catalog_aux_only_vm_eligible(tmp_path: Path) -> None:
    aux = {a["id"]: a for a in build_catalog(tmp_path)["aux"]}
    assert "storage-backup-mount" not in aux
    assert "storage-migrate" not in aux
    loc = aux["storage-locations"]
    assert {a["name"] for a in loc["args"]} == {"fast", "backup"}
    assert all("default" in a and "description" in a for a in loc["args"])


def test_catalog_default_components_from_install_defaults(tmp_path: Path) -> None:
    defaults = build_catalog(tmp_path)["default_components"]
    assert defaults[:3] == ["uv", "python", "node"]


def test_missing_defaults_file_raises(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(vm_catalog, "INSTALL_DEFAULTS_YAML", tmp_path / "none.yaml")
    with pytest.raises(FileNotFoundError, match="install defaults missing"):
        build_catalog(tmp_path)


def test_defaults_without_components_raises(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    bad = tmp_path / "d.yaml"
    bad.write_text("other: 1\n")
    monkeypatch.setattr(vm_catalog, "INSTALL_DEFAULTS_YAML", bad)
    with pytest.raises(CatalogDefaultsError):
        build_catalog(tmp_path)


def test_print_catalog_is_json(tmp_path: Path, capsys: pytest.CaptureFixture) -> None:
    print_catalog(tmp_path)
    assert "tools" in json.loads(capsys.readouterr().out)


def test_vm_main_catalog(capsys: pytest.CaptureFixture) -> None:
    assert main(["catalog"]) == 0
    assert "repos" in json.loads(capsys.readouterr().out)
