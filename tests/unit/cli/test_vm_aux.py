"""Unit tests for guest aux feature validation."""

from __future__ import annotations

from workspace.cli.vm_aux import aux_defaults_document, aux_issues, vm_eligible_features
from workspace.scripts.bootstrap_aux_defs import AuxManifest, load_registry
from workspace.types.vm import VMAuxFeature


def _manifest() -> AuxManifest:
    return AuxManifest.model_validate(
        {
            "groups": ["G"],
            "features": [
                {
                    "id": "base",
                    "label": "Base",
                    "description": "d",
                    "group": "G",
                    "scope": "agent",
                    "action": "install-diagnostics",
                    "args": {"path": {"default": "/x"}},
                },
                {
                    "id": "child",
                    "label": "Child",
                    "description": "d",
                    "group": "G",
                    "scope": "agent",
                    "action": "install-moderator",
                    "requires": ["base"],
                },
                {
                    "id": "rooty",
                    "label": "Root",
                    "description": "d",
                    "group": "G",
                    "scope": "root",
                    "action": "storage-mount-backup",
                },
                {
                    "id": "needs-root",
                    "label": "Needs root",
                    "description": "d",
                    "group": "G",
                    "scope": "agent",
                    "action": "storage-migrate",
                    "requires": ["rooty"],
                },
            ],
        }
    )


def _sel(**kw: object) -> VMAuxFeature:
    return VMAuxFeature.model_validate(kw)


def test_eligible_excludes_root_and_root_dependents() -> None:
    assert [f.id for f in vm_eligible_features(_manifest())] == ["base", "child"]


def test_real_registry_eligibility() -> None:
    ids = {f.id for f in vm_eligible_features(load_registry())}
    assert "storage-locations" in ids
    assert "storage-migrate" not in ids
    assert "storage-backup-mount" not in ids


def test_valid_selection_has_no_issues() -> None:
    aux = {
        "base": _sel(enabled=True, args={"path": "/y"}),
        "child": _sel(enabled=True),
    }
    assert aux_issues(aux, _manifest()) == []


def test_issue_kinds() -> None:
    aux = {
        "nope": _sel(enabled=True),
        "rooty": _sel(enabled=True),
        "needs-root": _sel(enabled=True),
        "base": _sel(enabled=False, args={"path": " ", "extra": "1"}),
        "child": _sel(enabled=True),
    }
    issues = aux_issues(aux, _manifest())
    assert issues == [
        "unknown aux feature: nope",
        "aux feature rooty needs root scope and cannot run in a VM",
        "aux feature needs-root needs root scope and cannot run in a VM",
        "empty arg for aux feature base: path",
        "unknown arg for aux feature base: extra",
        "aux feature child requires base",
    ]


def test_defaults_document_shape() -> None:
    doc = aux_defaults_document({"base": _sel(enabled=True, args={"path": "/y"})})
    assert doc == {"features": {"base": {"enabled": True, "args": {"path": "/y"}}}}
