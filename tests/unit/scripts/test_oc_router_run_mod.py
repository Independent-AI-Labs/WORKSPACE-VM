"""Moderator replay reaches one session only, on real routers and processes."""

from __future__ import annotations

import subprocess
from pathlib import Path

import pytest

from tests.unit.scripts.test_oc_router_restart import (
    DB,
    SCRIPTS,
    RouterHarness,
    _get,
    harness,
)

__all__ = ["harness"]


def _ensure(router: RouterHarness) -> str:
    return router.helper("ensure", "--db", DB, "--opencode", str(router.opencode))


@pytest.mark.parametrize("force", [False, True])
def test_running_router_replays_for_the_requested_session_only(
    harness: RouterHarness, force: bool
) -> None:
    url = _ensure(harness)
    before = harness.owner_pid(url)
    flags = ["--force"] if force else []

    harness.helper("run-mod", "--url", url, "--session", "ses_one", *flags)

    replayed = _get(f"{url}/session/ses_one")
    other = _get(f"{url}/session/ses_two")
    assert replayed["replay"] == "ses_one"
    assert replayed.get("force") == ("1" if force else None)
    assert "replay" not in other
    assert harness.owner_pid(url) != before


@pytest.mark.parametrize("name", ["oc", "ocb"])
def test_wrapper_requests_the_replay_and_attaches(
    harness: RouterHarness, tmp_path: Path, name: str
) -> None:
    binary = tmp_path / "wrapped-opencode"
    binary.write_text(
        "#!/bin/bash\n"
        f'if [[ "$1" == serve ]]; then exec "{harness.opencode}" "$@"; fi\n'
        'printf "%s\\n" "$@"\n'
    )
    binary.chmod(0o755)
    home = tmp_path / "home"
    home.mkdir()
    env = {
        **harness.env,
        "HOME": str(home),
        "XDG_CONFIG_HOME": str(home / "config"),
        "XDG_DATA_HOME": str(home / "data"),
        "OPENCODE_BINARY": str(binary),
    }
    env.pop("OPENCODE_CONFIG_DIR", None)

    try:
        result = subprocess.run(
            [str(SCRIPTS / "bin" / name), "--db", DB, "--run-mod", "ses_one"],
            env=env,
            cwd=tmp_path,
            capture_output=True,
            text=True,
            timeout=90,
            check=True,
        )
    except subprocess.CalledProcessError as failure:
        pytest.fail(f"{name} exited {failure.returncode}: {failure.stderr}")

    lines = result.stdout.splitlines()
    url, *rest = lines[lines.index("attach") + 1 :]
    assert rest == ["--dir", str(tmp_path), "--session", "ses_one"]
    assert _get(f"{url}/session/ses_one")["replay"] == "ses_one"


def test_busy_session_is_kept_and_reported(harness: RouterHarness) -> None:
    url = _ensure(harness)
    before = harness.owner_pid(url)
    harness.busy.touch()

    with pytest.raises(subprocess.CalledProcessError):
        harness.helper("run-mod", "--url", url, "--session", "ses_one")

    assert harness.owner_pid(url) == before
    assert "replay" not in _get(f"{url}/session/ses_one")


def test_replay_flags_of_the_starting_shell_reach_no_session(
    harness: RouterHarness,
) -> None:
    harness.env["AGENTCI_RUN_MOD"] = "1"
    harness.env["AGENTCI_RUN_MOD_SESSION"] = "ses_other"

    url = _ensure(harness)

    assert "replay" not in _get(f"{url}/session/ses_one")
