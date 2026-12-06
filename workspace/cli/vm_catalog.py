"""`vm catalog`: everything a VM can install, as JSON (SPEC-VM-HYPERVISOR §5.4)."""

from __future__ import annotations

import json
from pathlib import Path
from typing import TypedDict

import yaml

from workspace.cli.vm_aux import vm_eligible_features
from workspace.cli.vm_provision_spec import implied_repo_ids, repo_present
from workspace.config_utils import PROJECT_ROOT
from workspace.scripts.bootstrap_aux_defs import load_registry
from workspace.scripts.bootstrap_component_defs import (
    ALL_COMPONENTS,
    GROUPS,
    WORKSPACE_REPOS_GROUP,
    load_workspace_clones,
)
from workspace.scripts.bootstrap_components import ComponentType

INSTALL_DEFAULTS_YAML = PROJECT_ROOT / "workspace" / "config" / "install-defaults.yaml"


class CatalogDefaultsError(ValueError):
    """install-defaults.yaml is missing its components list."""


class CatalogTool(TypedDict):
    """One installable tool in the catalog."""

    name: str
    label: str
    description: str
    group: str
    needs: list[str]


class CatalogRepo(TypedDict):
    """One workspace repo in the catalog."""

    id: str
    directory: str
    label: str
    description: str
    mandatory: bool
    present_on_host: bool
    implied_by: list[str]


class CatalogAuxArg(TypedDict):
    """One argument of an aux feature."""

    name: str
    description: str
    default: str


class CatalogAuxFeature(TypedDict):
    """One aux feature a guest can run."""

    id: str
    label: str
    description: str
    group: str
    requires: list[str]
    args: list[CatalogAuxArg]


class VMCatalog(TypedDict):
    """The `vm catalog` JSON document."""

    groups: list[str]
    tools: list[CatalogTool]
    repos: list[CatalogRepo]
    aux: list[CatalogAuxFeature]
    default_components: list[str]


def _default_components(path: Path) -> list[str]:
    if not path.is_file():
        msg = f"install defaults missing: {path}"
        raise FileNotFoundError(msg)
    data = yaml.safe_load(path.read_text()) or {}
    components = data.get("components")
    if not isinstance(components, list) or not all(
        isinstance(c, str) for c in components
    ):
        msg = f"install defaults have no components list: {path}"
        raise CatalogDefaultsError(msg)
    return list(components)


def build_catalog(root: Path) -> VMCatalog:
    """Catalog for a host workspace rooted at `root`."""
    tools: list[CatalogTool] = [
        CatalogTool(
            name=c.name,
            label=c.label,
            description=c.description,
            group=c.group,
            needs=list(c.needs),
        )
        for c in ALL_COMPONENTS
        if c.type != ComponentType.WORKSPACE_REPO
    ]
    implied = implied_repo_ids()
    repos: list[CatalogRepo] = [
        CatalogRepo(
            id=repo_id,
            directory=entry.path.rstrip("/"),
            label=repo_id,
            description=entry.remote,
            mandatory=entry.mandatory,
            present_on_host=repo_present(root, entry.path.rstrip("/")),
            implied_by=implied.get(repo_id, []),
        )
        for repo_id, entry in load_workspace_clones().workspaceClones.items()
    ]
    aux: list[CatalogAuxFeature] = [
        CatalogAuxFeature(
            id=f.id,
            label=f.label,
            description=f.description,
            group=f.group,
            requires=list(f.requires),
            args=[
                CatalogAuxArg(
                    name=name, description=spec.description, default=spec.default
                )
                for name, spec in f.args.items()
            ],
        )
        for f in vm_eligible_features(load_registry())
    ]
    return VMCatalog(
        groups=[g for g in GROUPS if g != WORKSPACE_REPOS_GROUP],
        tools=tools,
        repos=repos,
        aux=aux,
        default_components=_default_components(INSTALL_DEFAULTS_YAML),
    )


def print_catalog(root: Path) -> None:
    print(json.dumps(build_catalog(root), indent=2))
