"""Guest auxiliary feature selection (VMConfig.aux) against install-aux.yaml.

Guests run `install-aux-ci --scope agent` with a per-VM defaults file, so only
agent-scope features whose dependencies are also agent-scope are eligible.
"""

from __future__ import annotations

from typing import TypedDict

from workspace.scripts.bootstrap_aux_defs import AuxFeature, AuxManifest
from workspace.types.vm import VMAuxFeature


class AuxFeatureDefaults(TypedDict):
    """One feature's entry in install-aux-defaults.yaml."""

    enabled: bool
    args: dict[str, str]


class AuxDefaultsDocument(TypedDict):
    """install-aux-defaults.yaml document shape."""

    features: dict[str, AuxFeatureDefaults]


def _eligible(feature: AuxFeature, by_id: dict[str, AuxFeature]) -> bool:
    if feature.scope != "agent":
        return False
    return all(_eligible(by_id[dep], by_id) for dep in feature.requires)


def vm_eligible_features(manifest: AuxManifest) -> list[AuxFeature]:
    """Features a guest can run, in registry order."""
    by_id = {feature.id: feature for feature in manifest.features}
    return [f for f in manifest.features if _eligible(f, by_id)]


def aux_issues(aux: dict[str, VMAuxFeature], manifest: AuxManifest) -> list[str]:
    """Every reason the selection cannot run in a guest. Empty = valid."""
    by_id = {feature.id: feature for feature in manifest.features}
    eligible = {feature.id for feature in vm_eligible_features(manifest)}
    issues: list[str] = []
    for feature_id, selection in aux.items():
        feature = by_id.get(feature_id)
        if feature is None:
            issues.append(f"unknown aux feature: {feature_id}")
            continue
        if feature_id not in eligible:
            issues.append(
                f"aux feature {feature_id} needs root scope and cannot run in a VM"
            )
            continue
        for arg_name, value in selection.args.items():
            if arg_name not in feature.args:
                issues.append(f"unknown arg for aux feature {feature_id}: {arg_name}")
            elif not value.strip():
                issues.append(f"empty arg for aux feature {feature_id}: {arg_name}")
        if selection.enabled:
            for dep in feature.requires:
                dep_sel = aux.get(dep)
                if dep_sel is None or not dep_sel.enabled:
                    issues.append(f"aux feature {feature_id} requires {dep}")
    return issues


def aux_defaults_document(
    aux: dict[str, VMAuxFeature],
) -> AuxDefaultsDocument:
    """install-aux-defaults.yaml shape for the guest's AUX_DEFAULTS."""
    return {
        "features": {
            feature_id: AuxFeatureDefaults(enabled=sel.enabled, args=dict(sel.args))
            for feature_id, sel in aux.items()
        }
    }
