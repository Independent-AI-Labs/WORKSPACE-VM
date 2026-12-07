"""Unit tests for the _pull_workspace_repo helper (staged mode, pull, clone)."""

import subprocess
from pathlib import Path
from unittest.mock import patch

from workspace.scripts.bootstrap_components import Component, ComponentType
from workspace.scripts.bootstrap_install import _pull_workspace_repo


class TestPullWorkspaceRepo:
    """Tests for _pull_workspace_repo helper."""

    @patch("workspace.scripts.bootstrap_install.subprocess.run")
    def test_pulls_existing_repo(self, mock_run) -> None:
        comp = Component(
            name="test",
            label="T",
            description="T",
            type=ComponentType.WORKSPACE_REPO,
            group="Workspace Repositories",
            detect_path="projects/TEST",
        )
        with patch.object(Path, "exists", return_value=True):
            result = _pull_workspace_repo(comp)
        assert result is True
        mock_run.assert_called_once()

    @patch("workspace.scripts.bootstrap_install.subprocess.run")
    def test_staged_repos_skip_pull(self, mock_run, monkeypatch) -> None:
        """VM builds set WORKSPACE_REPOS_STAGED=1: no pull, explicit success."""
        monkeypatch.setenv("WORKSPACE_REPOS_STAGED", "1")
        comp = Component(
            name="test",
            label="T",
            description="T",
            type=ComponentType.WORKSPACE_REPO,
            group="Workspace Repositories",
            detect_path="projects/TEST",
        )
        assert _pull_workspace_repo(comp) is True
        mock_run.assert_not_called()

    @patch("workspace.scripts.bootstrap_install.subprocess.run")
    def test_pull_failure_returns_false(self, mock_run) -> None:
        mock_run.side_effect = subprocess.CalledProcessError(
            returncode=1, cmd="git pull"
        )
        comp = Component(
            name="test",
            label="T",
            description="T",
            type=ComponentType.WORKSPACE_REPO,
            group="Workspace Repositories",
            detect_path="projects/TEST",
        )
        with patch.object(Path, "exists", return_value=True):
            assert _pull_workspace_repo(comp) is False

    @patch("workspace.scripts.bootstrap_install.subprocess.run")
    def test_skips_when_no_detect_path(self, mock_run) -> None:
        comp = Component(
            name="test",
            label="T",
            description="T",
            type=ComponentType.WORKSPACE_REPO,
            group="Workspace Repositories",
        )
        _pull_workspace_repo(comp)
        mock_run.assert_not_called()

    @patch("workspace.scripts.bootstrap_install.subprocess.run")
    def test_clones_missing_repo_via_bootstrap(self, mock_run) -> None:
        """Missing repo (no .git) calls bootstrap-repos --include."""
        comp = Component(
            name="workspace-portal",
            label="T",
            description="T",
            type=ComponentType.WORKSPACE_REPO,
            group="Workspace Repositories",
            detect_path="projects/PORTAL",
        )
        with patch.object(Path, "exists", return_value=False):
            _pull_workspace_repo(comp)
        mock_run.assert_called_once()
        call_args = mock_run.call_args[0][0]
        assert call_args[0] == "bash"
        assert "--include" in call_args
        assert call_args[-1] == "workspace-portal"

    @patch("workspace.scripts.bootstrap_install.subprocess.run")
    def test_clone_failure_does_not_crash(self, mock_run) -> None:
        """bootstrap-repos failure prints error but does not raise."""
        mock_run.side_effect = subprocess.CalledProcessError(
            returncode=1, cmd="bootstrap-repos"
        )
        comp = Component(
            name="workspace-portal",
            label="T",
            description="T",
            type=ComponentType.WORKSPACE_REPO,
            group="Workspace Repositories",
            detect_path="projects/PORTAL",
        )
        with patch.object(Path, "exists", return_value=False):
            result = _pull_workspace_repo(comp)
        assert result is False
        mock_run.assert_called_once()
