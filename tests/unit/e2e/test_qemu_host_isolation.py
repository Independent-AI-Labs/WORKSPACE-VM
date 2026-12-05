"""Unit tests for the QEMU host-isolation fingerprint."""

from __future__ import annotations

import hashlib
import os
from pathlib import Path

import pytest

from tests.e2e.qemu_host_isolation import (
    HostGitFingerprint,
    _identity,
    assert_host_git_unchanged,
)


def _fingerprint(path: Path) -> HostGitFingerprint:
    return HostGitFingerprint(
        git_exists=True,
        git_identity=_identity(path),
        git_mode=None,
        original_exists=False,
        bash_exists=False,
        bash_identity="",
        bash_mode=None,
        bash_real_exists=False,
    )


def test_identity_hashes_a_readable_binary(tmp_path: Path) -> None:
    binary = tmp_path / "git"
    binary.write_bytes(b"\x7fELF payload")
    expected = hashlib.sha256(b"\x7fELF payload").hexdigest()
    assert _identity(binary) == f"sha256:{expected}"


def test_identity_detects_a_content_change(tmp_path: Path) -> None:
    binary = tmp_path / "git"
    binary.write_bytes(b"first")
    before = _fingerprint(binary)
    binary.write_bytes(b"second")
    after = _fingerprint(binary)
    with pytest.raises(AssertionError):
        assert_host_git_unchanged(before, after)


@pytest.mark.skipif(os.geteuid() == 0, reason="root reads a mode-000 file")
def test_identity_uses_metadata_when_read_is_denied(tmp_path: Path) -> None:
    binary = tmp_path / "git"
    binary.write_bytes(b"sealed")
    binary.chmod(0o000)
    with pytest.raises(PermissionError):
        binary.open("rb").close()
    identity = _identity(binary)
    assert identity.startswith("meta:")
    st = binary.stat()
    assert f":{st.st_size}:" in identity
    assert f":{st.st_ino}" in identity


@pytest.mark.skipif(os.geteuid() == 0, reason="root reads a mode-000 file")
def test_metadata_basis_detects_a_timestamp_change(tmp_path: Path) -> None:
    binary = tmp_path / "git"
    binary.write_bytes(b"sealed")
    binary.chmod(0o000)
    before = _fingerprint(binary)
    st = binary.stat()
    os.utime(binary, ns=(st.st_atime_ns, st.st_mtime_ns + 1_000_000_000))
    after = _fingerprint(binary)
    assert before != after
    with pytest.raises(AssertionError):
        assert_host_git_unchanged(before, after)


@pytest.mark.skipif(os.geteuid() == 0, reason="root reads a mode-000 file")
def test_metadata_basis_detects_a_mode_change(tmp_path: Path) -> None:
    binary = tmp_path / "git"
    binary.write_bytes(b"sealed")
    binary.chmod(0o000)
    before = _fingerprint(binary)
    binary.chmod(0o111)
    after = _fingerprint(binary)
    with pytest.raises(AssertionError):
        assert_host_git_unchanged(before, after)
