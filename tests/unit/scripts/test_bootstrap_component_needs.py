"""Unit tests for explicit component `needs` dependency expansion."""

import pytest

from workspace.scripts.bootstrap_component_defs import (
    UnknownComponentNeedError,
    get_component_by_name,
    resolve_component_needs,
)
from workspace.scripts.bootstrap_components import Component, ComponentType


class TestResolveComponentNeeds:
    """Tests for the explicit component `needs` dependency expansion."""

    def test_opencode_pulls_node_first(self) -> None:
        opencode = get_component_by_name("opencode")
        assert opencode is not None
        ordered = resolve_component_needs([opencode])
        names = [c.name for c in ordered]
        assert "node" in names
        assert names.index("node") < names.index("opencode")

    def test_no_needs_unchanged(self) -> None:
        uv = get_component_by_name("uv")
        assert uv is not None
        assert [c.name for c in resolve_component_needs([uv])] == ["uv"]

    def test_deduplicates(self) -> None:
        opencode = get_component_by_name("opencode")
        assert opencode is not None
        ordered = resolve_component_needs([opencode, opencode])
        assert [c.name for c in ordered].count("opencode") == 1

    def test_unknown_need_raises(self) -> None:
        fake = Component(
            name="fake",
            label="fake",
            description="fake",
            type=ComponentType.SCRIPT,
            group="g",
            needs=["definitely-not-a-component"],
        )
        with pytest.raises(
            UnknownComponentNeedError, match="definitely-not-a-component"
        ):
            resolve_component_needs([fake])
