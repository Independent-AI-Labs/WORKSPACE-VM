"""E2E: WORKSPACE-GUARD authoritative gate inside QEMU guest."""

from __future__ import annotations

import os
from pathlib import Path

import pytest

from tests.e2e.qemu_availability import qemu_e2e_available
from tests.e2e.qemu_cleanup import _VMS_DIR, QemuTracker, run_vm_create
from tests.e2e.qemu_host_isolation import assert_host_git_unchanged, snapshot_host_git
from workspace.cli import process as proc

_GUARD_CONFIG = Path("workspace/config/vm-guard-qemu.yaml")
_E2E_GUEST = Path("scripts/e2e/workspace-guard-guest.sh")
_CREATE_TIMEOUT = 3600
_GUARD_TIMEOUT = 1800
_ACL_TOOLS = (
    Path("/usr/bin/setfacl"),
    Path("/usr/bin/getfacl"),
    Path("/usr/lib/x86_64-linux-gnu/libacl.so.1"),
)


def _stage_acl_tools(port: int, key: Path) -> None:
    """Copy the host acl tools into the offline guest for wsgit provisioning."""
    missing = [str(p) for p in _ACL_TOOLS if not p.is_file()]
    assert not missing, f"host acl tools missing: {missing}"
    ssh_opts = [
        "-i",
        str(key),
        "-o",
        "StrictHostKeyChecking=no",
        "-o",
        "UserKnownHostsFile=/dev/null",
    ]
    proc.run_result(
        [
            "ssh",
            *ssh_opts,
            "-p",
            str(port),
            "workspace@127.0.0.1",
            "mkdir",
            "-p",
            "/tmp/acl-stage",
        ],
        capture_output=True,
        text=True,
        timeout=120,
    )
    proc.run_result(
        [
            "scp",
            *ssh_opts,
            "-P",
            str(port),
            *[str(p) for p in _ACL_TOOLS],
            "workspace@127.0.0.1:/tmp/acl-stage/",
        ],
        capture_output=True,
        text=True,
        timeout=120,
    )


def _qemu_guard_available() -> bool:
    return _E2E_GUEST.is_file() and qemu_e2e_available(_GUARD_CONFIG)


@pytest.mark.e2e
@pytest.mark.skipif(
    not _qemu_guard_available(),
    reason="qemu, genisoimage, or guard config not available",
)
def test_vm_qemu_guard_e2e_guest(qemu_tracker: QemuTracker) -> None:
    """Provision guard VM, run e2e-guest.sh, verify host git unchanged."""
    before = snapshot_host_git()

    create = run_vm_create(_GUARD_CONFIG, timeout=_CREATE_TIMEOUT, tracker=qemu_tracker)
    assert create.returncode == 0, create.stderr + create.stdout

    uuid = qemu_tracker.uuids[-1]
    vm_dir = _VMS_DIR / uuid
    port = int((vm_dir / "ssh_port").read_text().strip())
    key = vm_dir / "qemu_ssh_ed25519"

    _stage_acl_tools(port, key)

    guard = proc.run_result(
        [
            "ssh",
            "-i",
            str(key),
            "-o",
            "StrictHostKeyChecking=no",
            "-o",
            "UserKnownHostsFile=/dev/null",
            "-p",
            str(port),
            "workspace@127.0.0.1",
            "sudo",
            "bash",
            "/opt/workspace/scripts/e2e/workspace-guard-guest.sh",
        ],
        capture_output=True,
        text=True,
        timeout=_GUARD_TIMEOUT,
    )
    print(guard.stdout, end="")
    if log_path := os.environ.get("GUARD_E2E_GUEST_LOG"):
        Path(log_path).write_text(guard.stdout + guard.stderr)
    assert guard.returncode == 0, guard.stdout + guard.stderr
    assert "PASS:" in guard.stdout, guard.stdout + guard.stderr

    after = snapshot_host_git()
    assert_host_git_unchanged(before, after)
