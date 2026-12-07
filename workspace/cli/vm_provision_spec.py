"""Shared guest provisioning spec for every VM backend.

Podman (Dockerfile.vm.j2) and QEMU (qemu_provision.py) render their staging
and install steps from this module. See SPEC-VM-HYPERVISOR §5.
"""

from __future__ import annotations

import shlex
from pathlib import Path

import yaml
from pydantic import BaseModel, ConfigDict

from workspace.cli.vm_aux import aux_defaults_document
from workspace.scripts.bootstrap_component_defs import (
    ALL_COMPONENTS,
    load_workspace_clones,
)
from workspace.scripts.bootstrap_components import ComponentType
from workspace.types.vm import VMConfig

CHECKOUT_PATHS: tuple[str, ...] = (
    "Makefile",
    "pyproject.toml",
    "moon.yml",
    "workspace/",
    "config/",
    "res/",
    "tests/",
)

# Build and tool caches. Never copied into a guest.
EXCLUDES: tuple[str, ...] = (
    ".vms/",
    ".venv/",
    "node_modules/",
    "__pycache__/",
    "target/",
    ".mypy_cache/",
    ".pytest_cache/",
    ".ruff_cache/",
)

# The root checkout is not a git repo in the guest; project repos keep .git
# because bootstrap-repos and walk-projects require .git/HEAD.
CHECKOUT_EXCLUDES: tuple[str, ...] = (*EXCLUDES, ".git/")

INSTALL_DEFAULTS_NAME = "vm-install-defaults.yaml"
AUX_DEFAULTS_NAME = "vm-install-aux-defaults.yaml"


class StagedRepo(BaseModel):
    """One workspace repo copied from the host checkout."""

    model_config = ConfigDict(frozen=True)

    id: str
    directory: str


class ProvisionSpec(BaseModel):
    """What a guest receives: checkout paths, repos, excludes."""

    model_config = ConfigDict(frozen=True)

    checkout_paths: tuple[str, ...]
    repos: tuple[StagedRepo, ...]


class MissingHostRepoError(RuntimeError):
    """Required repos are not checked out on the host."""

    def __init__(self, repos: list[StagedRepo]) -> None:
        names = ", ".join(f"{r.id} ({r.directory})" for r in repos)
        super().__init__(
            f"required repo(s) not checked out on the host: {names} "
            "- run: make ensure-repos"
        )
        self.repos = repos


def implied_repo_ids() -> dict[str, list[str]]:
    """Map repo id -> tool names whose detect_path lives inside that repo."""
    clones = load_workspace_clones().workspaceClones
    implied: dict[str, list[str]] = {}
    for comp in ALL_COMPONENTS:
        if comp.type == ComponentType.WORKSPACE_REPO or not comp.detect_path:
            continue
        for repo_id, entry in clones.items():
            if comp.detect_path.startswith(entry.path.rstrip("/") + "/"):
                implied.setdefault(repo_id, []).append(comp.name)
    return implied


def build_provision_spec(components: list[str]) -> ProvisionSpec:
    """Mandatory repos + repo ids in components + repos implied by tools."""
    clones = load_workspace_clones().workspaceClones
    implied = implied_repo_ids()
    selected = set(components)
    repos = tuple(
        StagedRepo(id=repo_id, directory=entry.path.rstrip("/"))
        for repo_id, entry in clones.items()
        if entry.mandatory
        or repo_id in selected
        or any(tool in selected for tool in implied.get(repo_id, []))
    )
    return ProvisionSpec(checkout_paths=CHECKOUT_PATHS, repos=repos)


def repo_present(root: Path, directory: str) -> bool:
    return (root / directory / ".git" / "HEAD").is_file()


def missing_host_repos(spec: ProvisionSpec, root: Path) -> list[StagedRepo]:
    return [r for r in spec.repos if not repo_present(root, r.directory)]


def require_host_repos(spec: ProvisionSpec, root: Path) -> None:
    missing = missing_host_repos(spec, root)
    if missing:
        raise MissingHostRepoError(missing)


# Every .gitignore under the copied tree adds exclude rules (rsync dir-merge),
# so build outputs such as `.next/` or `dist/` never reach the guest: it gets
# what a clone has plus untracked, non-ignored work.
GITIGNORE_FILTER = "--filter=:- .gitignore"


def _rsync_line(src: str, dst: str, excludes: tuple[str, ...], sudo: bool) -> str:
    flags = " ".join(
        [
            *(f"--exclude={shlex.quote(item)}" for item in excludes),
            shlex.quote(GITIGNORE_FILTER),
        ]
    )
    prefix = "sudo " if sudo else ""
    return f"{prefix}rsync -a {flags} {shlex.quote(src)} {shlex.quote(dst)}"


def staging_commands(
    spec: ProvisionSpec, src_root: str, dst_root: str, *, sudo: bool
) -> list[str]:
    """Shell commands that copy the spec from src_root to dst_root."""
    prefix = "sudo " if sudo else ""
    rel_paths = [*spec.checkout_paths, *(r.directory for r in spec.repos)]
    parents = sorted(
        {dst_root}
        | {
            f"{dst_root}/{parent}"
            for parent in (str(Path(p.rstrip("/")).parent) for p in rel_paths)
            if parent != "."
        }
    )
    return [
        f"{prefix}mkdir -p {' '.join(shlex.quote(p) for p in parents)}",
        *(
            _rsync_line(
                f"{src_root}/{path}", f"{dst_root}/{path}", CHECKOUT_EXCLUDES, sudo
            )
            for path in spec.checkout_paths
        ),
        *(
            _rsync_line(
                f"{src_root}/{repo.directory}/",
                f"{dst_root}/{repo.directory}/",
                EXCLUDES,
                sudo,
            )
            for repo in spec.repos
        ),
    ]


def install_ci_command(
    install_defaults: str, aux_defaults: str, workspace_root: str
) -> str:
    # Repos are staged from the host; the guest has no git credentials, so
    # install-ci must not pull (explicit staged mode, never an alternate path).
    # CI_WORKSPACE_ROOT is explicit: the deployed CI (/opt/workspace-ci) sits
    # outside the guest workspace, so ci.sh's walk-up cannot infer the root.
    # Passed as a make variable so it exports to every nested repo's recipes.
    # PLAYWRIGHT_BROWSERS_PATH points at the writable checkout boot dir the
    # browser component already populated; the sealed CI boot is root-owned
    # and the non-root install cannot write Chromium there.
    browsers = f"{workspace_root}/.boot-linux/playwright-browsers"
    return (
        f"make install-ci INSTALL_DEFAULTS={shlex.quote(install_defaults)} "
        f"AUX_DEFAULTS={shlex.quote(aux_defaults)} WORKSPACE_REPOS_STAGED=1 "
        f"CI_WORKSPACE_ROOT={shlex.quote(workspace_root)} "
        f"PLAYWRIGHT_BROWSERS_PATH={shlex.quote(browsers)}"
    )


# The sealed CI toolchain is deployed here in every guest (both backends).
DEPLOYED_CI_ROOT = "/opt/workspace-ci"


def guest_boot_node_commands(workspace_root: str) -> list[str]:
    # The `node` component provisions Node into the sealed CI boot dir, but
    # repos resolve the checkout boot layout (node-env/bin, bin/node). Link the
    # single CI Node source into the workspace boot - explicit configuration,
    # one Node, never a system or alternate Node.
    ws_boot = f"{workspace_root}/.boot-linux"
    ci_boot = f"{DEPLOYED_CI_ROOT}/.boot-linux"
    cmds = [
        f"mkdir -p {shlex.quote(ws_boot + '/bin')}",
        f"ln -sfn {shlex.quote(ci_boot + '/node-env')} "
        f"{shlex.quote(ws_boot + '/node-env')}",
    ]
    cmds.extend(
        f"ln -sfn {shlex.quote(ci_boot + '/bin/' + name)} "
        f"{shlex.quote(ws_boot + '/bin/' + name)}"
        for name in ("uv", "node", "npm")
    )
    return cmds


class InstallFiles(BaseModel):
    model_config = ConfigDict(frozen=True)

    install_defaults: Path
    aux_defaults: Path


def write_install_files(vm_dir: Path, cfg: VMConfig) -> InstallFiles:
    """Write per-VM component and aux defaults (host defaults never apply)."""
    files = InstallFiles(
        install_defaults=vm_dir / INSTALL_DEFAULTS_NAME,
        aux_defaults=vm_dir / AUX_DEFAULTS_NAME,
    )
    files.install_defaults.write_text(yaml.dump({"components": cfg.components}))
    files.aux_defaults.write_text(yaml.dump(aux_defaults_document(cfg.aux)))
    return files
