"""E2E: WORKSPACE-CI hardening claims inside a disposable QEMU guest."""

from __future__ import annotations

import os
from pathlib import Path

import pytest

from tests.e2e.qemu_availability import qemu_e2e_available
from tests.e2e.qemu_cleanup import _VMS_DIR, QemuTracker, run_vm_create
from tests.e2e.qemu_host_isolation import assert_host_git_unchanged, snapshot_host_git
from workspace.cli import process as proc

_CONFIG = Path("workspace/config/vm-guard-qemu.yaml")
_GUEST = Path("projects/WORKSPACE-CI/tests/qemu/audit_ci_claims.sh")


@pytest.mark.e2e
@pytest.mark.skipif(
    not (_GUEST.is_file() and qemu_e2e_available(_CONFIG)),
    reason="qemu, genisoimage, or CI claim script not available",
)
def test_vm_qemu_ci_hardening_claims(qemu_tracker: QemuTracker) -> None:
    before = snapshot_host_git()
    create = run_vm_create(_CONFIG, timeout=3600, tracker=qemu_tracker)
    assert create.returncode == 0, create.stderr + create.stdout

    uuid = qemu_tracker.uuids[-1]
    vm_dir = _VMS_DIR / uuid
    port = int((vm_dir / "ssh_port").read_text().strip())
    key = vm_dir / "qemu_ssh_ed25519"
    result = proc.run_result(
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
            "/opt/workspace/projects/WORKSPACE-CI/tests/qemu/audit_ci_claims.sh",
        ],
        capture_output=True,
        text=True,
        timeout=900,
    )
    print(result.stdout, end="")
    if log_path := os.environ.get("CI_E2E_GUEST_LOG"):
        Path(log_path).write_text(result.stdout + result.stderr)
    assert result.returncode == 0, result.stdout + result.stderr
    assert "CI CLAIM OPEN CI-01-BOOTSTRAP" in result.stdout
    assert "CI CLAIM FAIL" not in result.stdout

    after = snapshot_host_git()
    assert_host_git_unchanged(before, after)
