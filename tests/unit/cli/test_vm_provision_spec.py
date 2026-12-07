"""Unit tests for the shared VM provisioning spec."""

from __future__ import annotations

import shlex
import shutil
import subprocess
from pathlib import Path

import pytest
import yaml

from workspace.cli import vm_provision_spec as spec_mod
from workspace.cli.vm_provision_spec import (
    CHECKOUT_PATHS,
    EXCLUDES,
    GITIGNORE_FILTER,
    MissingHostRepoError,
    ProvisionSpec,
    StagedRepo,
    build_provision_spec,
    guest_boot_node_commands,
    implied_repo_ids,
    install_ci_command,
    missing_host_repos,
    require_host_repos,
    staging_commands,
    write_install_files,
)
from workspace.types.vm import VMConfig

_MANDATORY = {"workspace-ci", "workspace-dataops", "workspace-guard"}


def _ids(components: list[str]) -> set[str]:
    return {r.id for r in build_provision_spec(components).repos}


class TestBuildProvisionSpec:
    def test_mandatory_repos_always_staged(self) -> None:
        assert _ids([]) == _MANDATORY

    def test_selected_repo_ids_are_added(self) -> None:
        assert _ids(["uv", "workspace-portal"]) == {*_MANDATORY, "workspace-portal"}

    def test_tool_implies_its_repo(self) -> None:
        assert "workspace-browser" in _ids(["browser"])
        assert implied_repo_ids()["workspace-browser"] == ["browser"]

    def test_checkout_includes_res(self) -> None:
        spec = build_provision_spec([])
        assert spec.checkout_paths == CHECKOUT_PATHS
        assert "res/" in spec.checkout_paths

    def test_repo_directories_have_no_trailing_slash(self) -> None:
        for repo in build_provision_spec([]).repos:
            assert repo.directory.startswith("projects/")
            assert not repo.directory.endswith("/")


class TestHostRepos:
    def _root(self, tmp_path: Path, present: set[str]) -> Path:
        for repo in build_provision_spec(["workspace-portal"]).repos:
            if repo.id in present:
                git = tmp_path / repo.directory / ".git"
                git.mkdir(parents=True)
                (git / "HEAD").write_text("ref: refs/heads/main\n")
        return tmp_path

    def test_missing_repo_reported(self, tmp_path: Path) -> None:
        spec = build_provision_spec(["workspace-portal"])
        root = self._root(tmp_path, _MANDATORY)
        assert [r.id for r in missing_host_repos(spec, root)] == ["workspace-portal"]

    def test_require_raises_with_remediation(self, tmp_path: Path) -> None:
        spec = build_provision_spec(["workspace-portal"])
        root = self._root(tmp_path, _MANDATORY)
        with pytest.raises(MissingHostRepoError, match="make ensure-repos"):
            require_host_repos(spec, root)

    def test_dir_without_git_head_is_missing(self, tmp_path: Path) -> None:
        spec = build_provision_spec([])
        (tmp_path / "projects" / "WORKSPACE-CI").mkdir(parents=True)
        assert {r.id for r in missing_host_repos(spec, tmp_path)} == _MANDATORY

    def test_all_present_passes(self, tmp_path: Path) -> None:
        spec = build_provision_spec(["workspace-portal"])
        root = self._root(tmp_path, {*_MANDATORY, "workspace-portal"})
        require_host_repos(spec, root)


class TestStagingCommands:
    def test_parents_created_first(self) -> None:
        lines = staging_commands(build_provision_spec([]), "/src", "/dst", sudo=False)
        assert lines[0].startswith("mkdir -p ")
        assert "/dst/projects" in lines[0]

    def test_checkout_excludes_git_repos_keep_it(self) -> None:
        lines = staging_commands(build_provision_spec([]), "/src", "/dst", sudo=False)
        checkout = [ln for ln in lines if ln.endswith("/dst/workspace/")]
        repos = [ln for ln in lines if "/src/projects/" in ln]
        assert len(checkout) == 1
        assert "--exclude=.git/" in checkout[0]
        assert len(repos) == len(_MANDATORY)
        for line in repos:
            assert "--exclude=.git/" not in line
            for item in EXCLUDES:
                assert f"--exclude={item}" in line

    def test_every_line_honours_gitignore(self) -> None:
        lines = staging_commands(build_provision_spec([]), "/src", "/dst", sudo=False)
        rsync = [ln for ln in lines if " rsync " in f" {ln}"]
        assert rsync
        for line in rsync:
            assert shlex.split(line)[-3] == GITIGNORE_FILTER

    def test_gitignore_filter_skips_ignored_build_output(self, tmp_path: Path) -> None:
        if shutil.which("rsync") is None:
            pytest.fail("rsync is required for VM staging and must be installed")
        repo = "projects/WORKSPACE-PORTAL"
        src = tmp_path / "src"
        (src / repo / ".git").mkdir(parents=True)
        (src / repo / ".git" / "HEAD").write_text("ref: refs/heads/main\n")
        (src / repo / ".gitignore").write_text("/.next/\n*.log\n")
        (src / repo / ".next").mkdir()
        (src / repo / ".next" / "cache.bin").write_text("x")
        (src / repo / "debug.log").write_text("x")
        (src / repo / "app.ts").write_text("x")
        spec = ProvisionSpec(
            checkout_paths=(),
            repos=(StagedRepo(id="workspace-portal", directory=repo),),
        )
        dst = tmp_path / "dst"
        for line in staging_commands(spec, str(src), str(dst), sudo=False):
            subprocess.run(shlex.split(line), check=True)
        staged = dst / repo
        assert (staged / "app.ts").is_file()
        assert (staged / ".git" / "HEAD").is_file()
        assert (staged / ".gitignore").is_file()
        assert not (staged / ".next").exists()
        assert not (staged / "debug.log").exists()

    def test_sudo_prefix(self) -> None:
        lines = staging_commands(build_provision_spec([]), "/src", "/dst", sudo=True)
        assert all(ln.startswith("sudo ") for ln in lines)


def test_install_ci_command_passes_both_defaults() -> None:
    assert install_ci_command("/a.yaml", "/b.yaml", "/opt/workspace") == (
        "make install-ci INSTALL_DEFAULTS=/a.yaml AUX_DEFAULTS=/b.yaml "
        "WORKSPACE_REPOS_STAGED=1 CI_WORKSPACE_ROOT=/opt/workspace "
        "PLAYWRIGHT_BROWSERS_PATH=/opt/workspace/.boot-linux/playwright-browsers"
    )


def test_guest_boot_node_commands_link_ci_node() -> None:
    cmds = guest_boot_node_commands("/opt/workspace")
    assert cmds[0] == "mkdir -p /opt/workspace/.boot-linux/bin"
    assert (
        "ln -sfn /opt/workspace-ci/.boot-linux/node-env "
        "/opt/workspace/.boot-linux/node-env" in cmds
    )
    for name in ("uv", "node", "npm"):
        assert (
            f"ln -sfn /opt/workspace-ci/.boot-linux/bin/{name} "
            f"/opt/workspace/.boot-linux/bin/{name}" in cmds
        )


def test_write_install_files(tmp_path: Path) -> None:
    cfg = VMConfig.model_validate(
        {
            "components": ["uv", "node"],
            "aux": {
                "dataops-profiles": {"enabled": True, "args": {"profiles": "data"}}
            },
        }
    )
    files = write_install_files(tmp_path, cfg)
    assert files.install_defaults.name == spec_mod.INSTALL_DEFAULTS_NAME
    assert yaml.safe_load(files.install_defaults.read_text()) == {
        "components": ["uv", "node"]
    }
    assert yaml.safe_load(files.aux_defaults.read_text()) == {
        "features": {
            "dataops-profiles": {"enabled": True, "args": {"profiles": "data"}}
        }
    }


def test_write_install_files_empty_aux_selects_nothing(tmp_path: Path) -> None:
    files = write_install_files(
        tmp_path, VMConfig.model_validate({"components": ["uv"]})
    )
    assert yaml.safe_load(files.aux_defaults.read_text()) == {"features": {}}
