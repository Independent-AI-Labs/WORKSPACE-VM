"""oc --set-ctx changes one session only, on real wrappers, routers and processes."""

from __future__ import annotations

import json
import os
import signal
import subprocess
from pathlib import Path
from typing import Any

import pytest

from tests.unit.scripts.test_oc_router_restart import (
    DB,
    SCRIPTS,
    RouterHarness,
    _get,
    _wait,
    harness,
)

__all__ = ["harness"]

EXIT_USAGE = 2
SIZE = 256000
OUTPUT = 500
CONFIG = {
    "provider": {
        "gw": {
            "name": "Gateway (Test)",
            "models": {
                "model-x": {
                    "name": "Model X",
                    "limit": {"context": 1000, "output": OUTPUT},
                },
                "model-y": {
                    "name": "Model Y",
                    "limit": {"context": 2000, "output": OUTPUT},
                },
            },
        }
    }
}


class Wrapper:
    """Runs the oc wrapper with a client that only prints its arguments."""

    def __init__(self, router: RouterHarness, base: Path) -> None:
        self.router = router
        self.base = base
        self.config = base / "oc-config" / "opencode.jsonc"
        self.config.parent.mkdir()
        self.config.write_text(json.dumps(CONFIG))
        binary = base / "client"
        binary.write_text(
            "#!/bin/bash\n"
            f'if [[ "$1" == serve ]]; then exec "{router.opencode}" "$@"; fi\n'
            'printf "ARG:%s\\n" "$@"\n'
        )
        binary.chmod(0o755)
        home = base / "home"
        home.mkdir()
        self.env = {
            **router.env,
            "HOME": str(home),
            "XDG_DATA_HOME": str(home / "data"),
            "XDG_STATE_HOME": str(home / "state"),
            "OPENCODE_CONFIG_DIR": str(self.config.parent),
            "OPENCODE_BINARY": str(binary),
        }
        self.url = router.helper("ensure", "--db", DB, "--opencode", str(binary))

    def run(
        self, *args: str, size: int = SIZE, model: str = "gw/model-x", name: str = "oc"
    ) -> tuple[int, list[str], str]:
        command = [str(SCRIPTS / "bin" / name), "--db", DB]
        result: subprocess.CompletedProcess[str] | subprocess.CalledProcessError
        try:
            result = subprocess.run(
                [*command, "--set-ctx", model, str(size), *args],
                env=self.env,
                cwd=self.base,
                capture_output=True,
                text=True,
                timeout=90,
                check=True,
            )
        except subprocess.CalledProcessError as failure:
            result = failure
        lines = result.stdout.splitlines()
        client = [line[4:] for line in lines if line.startswith("ARG:")]
        return result.returncode, client, result.stderr

    def limits(self, session: str) -> dict[str, Any]:
        """The limits in the config of the server that owns this session."""
        config = _get(f"{self.url}/session/{session}")["config"]
        models = config.get("provider", {}).get("gw", {}).get("models", {})
        return {name: model["limit"] for name, model in models.items()}

    def pid(self, session: str) -> int:
        _get(f"{self.url}/session/{session}")
        owners = _get(f"{self.url}/__oc/owners")["owners"]
        return next(item["pid"] for item in owners if item["sessionID"] == session)


@pytest.fixture
def wrapper(harness: RouterHarness, tmp_path: Path) -> Wrapper:
    return Wrapper(harness, tmp_path)


@pytest.mark.parametrize("name", ["oc", "ocb"])
@pytest.mark.parametrize("resume", [("--session", "ses_one"), ("--session=ses_one",)])
def test_running_router_changes_the_resumed_session_only(
    wrapper: Wrapper, name: str, resume: tuple[str, ...]
) -> None:
    before = wrapper.pid("ses_two")

    code, client, errors = wrapper.run(*resume, name=name)

    assert code == 0, errors
    attach = ["attach", wrapper.url, "--dir", str(wrapper.base)]
    assert client == [*attach, "--session", "ses_one"]
    assert wrapper.limits("ses_one") == {"model-x": {"context": SIZE, "output": OUTPUT}}
    assert wrapper.limits("ses_two") == {}
    assert wrapper.pid("ses_two") == before
    assert json.loads(wrapper.config.read_text()) == CONFIG


def test_tui_opens_a_new_session_that_has_the_limit(
    wrapper: Wrapper, tmp_path: Path
) -> None:
    code, client, errors = wrapper.run()

    assert code == 0, errors
    assert client[0] == "attach"
    assert client[-2:] == ["--session", "ses_new"]
    assert wrapper.limits("ses_new")["model-x"]["context"] == SIZE
    assert json.loads((tmp_path / "created.json").read_text()) == {}


@pytest.mark.parametrize("task", [("do it",), ("--", "run", "do it")])
def test_run_creates_a_session_with_the_rules_of_opencode_run(
    wrapper: Wrapper, tmp_path: Path, task: tuple[str, ...]
) -> None:
    code, client, errors = wrapper.run(*task)

    assert code == 0, errors
    assert client[0] == "run"
    assert client[client.index("--session") + 1] == "ses_new"
    assert "do it" in client
    assert wrapper.limits("ses_new")["model-x"]["context"] == SIZE
    rules = json.loads((tmp_path / "created.json").read_text())["permission"]
    assert {rule["permission"]: rule["action"] for rule in rules} == {
        "question": "deny",
        "plan_enter": "deny",
        "plan_exit": "deny",
    }


def test_continue_uses_the_latest_session(wrapper: Wrapper) -> None:
    code, client, errors = wrapper.run("--continue")

    assert code == 0, errors
    assert "--continue" not in client
    assert client[-2:] == ["--session", "ses_latest"]
    assert wrapper.limits("ses_latest")["model-x"]["context"] == SIZE


def test_busy_session_is_kept_and_nothing_is_saved(
    wrapper: Wrapper, harness: RouterHarness
) -> None:
    before = wrapper.pid("ses_one")
    harness.busy.touch()

    code, client, errors = wrapper.run("--session", "ses_one", "--persist")

    assert code == EXIT_USAGE
    assert "session ses_one is busy" in errors
    assert client == []
    harness.busy.unlink()
    assert wrapper.pid("ses_one") == before
    assert wrapper.limits("ses_one") == {}
    assert json.loads(wrapper.config.read_text()) == CONFIG


def test_unknown_session_is_an_error(wrapper: Wrapper) -> None:
    code, client, errors = wrapper.run("--session", "ses_missing")

    assert code == EXIT_USAGE
    assert "session not found: ses_missing" in errors
    assert client == []


def test_limit_survives_a_dead_server_and_a_new_router(
    wrapper: Wrapper, harness: RouterHarness
) -> None:
    assert wrapper.run("--session", "ses_one")[0] == 0
    pid = wrapper.pid("ses_one")
    os.kill(pid, signal.SIGKILL)
    assert wrapper.limits("ses_one")["model-x"]["context"] == SIZE
    assert wrapper.pid("ses_one") != pid

    harness.helper("stop", "--db", DB)
    binary = wrapper.env["OPENCODE_BINARY"]
    wrapper.url = harness.helper("ensure", "--db", DB, "--opencode", binary)

    assert wrapper.limits("ses_one")["model-x"]["context"] == SIZE
    assert wrapper.limits("ses_two") == {}


def test_same_limit_keeps_the_server_and_other_models_keep_theirs(
    wrapper: Wrapper,
) -> None:
    assert wrapper.run("--session", "ses_one")[0] == 0
    before = wrapper.pid("ses_one")
    assert wrapper.run("--session", "ses_one")[0] == 0
    assert wrapper.pid("ses_one") == before

    assert wrapper.run("--session", "ses_one", model="Gateway (Test)/Model Y")[0] == 0

    assert wrapper.pid("ses_one") != before
    assert sorted(wrapper.limits("ses_one")) == ["model-x", "model-y"]


def test_deleted_session_loses_its_limit(wrapper: Wrapper) -> None:
    assert wrapper.run("--session", "ses_one")[0] == 0
    saved = wrapper.base / "workspace-oc-router" / f"{DB}.contexts.json"
    assert "ses_one" in saved.read_text()

    _get(f"{wrapper.url}/session/ses_one", "DELETE")

    _wait(lambda: json.loads(saved.read_text()) == {})


def test_persist_also_changes_the_config_file(wrapper: Wrapper) -> None:
    original = wrapper.config.read_text()

    code, _, errors = wrapper.run("--session", "ses_one", "--persist")

    assert code == 0, errors
    models = json.loads(wrapper.config.read_text())["provider"]["gw"]["models"]
    assert models["model-x"]["limit"] == {"context": SIZE, "output": OUTPUT}
    assert models["model-y"] == CONFIG["provider"]["gw"]["models"]["model-y"]
    assert wrapper.config.with_name("opencode.jsonc.bak").read_text() == original


def test_run_mod_can_be_combined(wrapper: Wrapper) -> None:
    code, client, errors = wrapper.run("--run-mod", "ses_one")

    assert code == 0, errors
    assert client[-2:] == ["--session", "ses_one"]
    assert wrapper.limits("ses_one")["model-x"]["context"] == SIZE
    assert _get(f"{wrapper.url}/session/ses_one")["replay"] == "ses_one"


@pytest.mark.parametrize(
    ("args", "message"),
    [
        (("--session", "ses_one", "--fork"), "cannot be combined with --fork"),
        (("--attach", "http://127.0.0.1:1", "hi"), "cannot be combined with --attach"),
        (("--run-mod",), "requires a session id"),
        (("--", "models"), "does not open one"),
    ],
)
def test_calls_without_a_session_to_change_are_rejected(
    wrapper: Wrapper, args: tuple[str, ...], message: str
) -> None:
    code, client, errors = wrapper.run(*args)

    assert code == EXIT_USAGE
    assert message in errors
    assert client == []
    assert _get(f"{wrapper.url}/__oc/owners")["owners"] == []
