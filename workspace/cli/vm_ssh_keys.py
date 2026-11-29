"""SSH key provisioning for Podman VMs. Keys never enter an image layer.

The ``ssh.mode`` key set (``inherit``: host ``~/.ssh``; ``custom``: listed
files) is used twice:

* build - every private key is a ``podman build --secret`` mounted only for
  the ``make install-ci`` RUN (git clones of private workspace repos). The
  host SSH agent is also forwarded (``--ssh default``) when one is running.
* runtime - every file becomes a podman secret, mounted at
  ``~/.ssh/<name>`` in the container (mode 0600, owned by the VM user).

Runtime secrets are named ``<uuid>-ssh-<n>`` and removed on destroy and on
a failed create. Podman's secret store keeps them user-private on the host.
"""

from __future__ import annotations

import os
import sys
from pathlib import Path
from typing import NamedTuple

from workspace.cli.vm_core import _podman
from workspace.types.vm import VM_CONTAINER_HOME, VMConfig

_INHERIT_EXTRAS = ("config", "known_hosts")
_PRIVATE_KEY_HEAD = b"PRIVATE KEY-----"


class SSHKeyError(RuntimeError):
    """Requested SSH key provisioning cannot be satisfied."""


class SSHFile(NamedTuple):
    src: Path
    name: str
    private: bool


def _is_private_key(path: Path) -> bool:
    with path.open("rb") as handle:
        head = handle.readline()
    return head.startswith(b"-----BEGIN ") and head.rstrip().endswith(_PRIVATE_KEY_HEAD)


def _inherit_sources(home: Path) -> list[Path]:
    ssh_dir = home / ".ssh"
    keys = sorted(p for p in ssh_dir.glob("id_*") if p.is_file())
    extras = [ssh_dir / n for n in _INHERIT_EXTRAS if (ssh_dir / n).is_file()]
    return [*keys, *extras]


def resolve_ssh_files(cfg: VMConfig, home: Path | None = None) -> list[SSHFile]:
    """Host files for ``cfg.ssh``; raises if the request cannot be met."""
    if cfg.ssh.mode == "none":
        return []
    if cfg.ssh.mode == "inherit":
        sources = _inherit_sources(home or Path.home())
    else:
        sources = [Path(os.path.expanduser(item)) for item in cfg.ssh.files]
    files: list[SSHFile] = []
    for src in sources:
        if not src.is_file():
            msg = f"vm: SSH file not found: {src}"
            raise FileNotFoundError(msg)
        files.append(SSHFile(src=src, name=src.name, private=_is_private_key(src)))
    names = [f.name for f in files]
    duplicates = sorted({n for n in names if names.count(n) > 1})
    if duplicates:
        msg = f"vm: SSH files share a name in ~/.ssh: {', '.join(duplicates)}"
        raise SSHKeyError(msg)
    if cfg.ssh.mode == "inherit" and not any(f.private for f in files):
        msg = "vm: ssh.mode inherit: no private key (~/.ssh/id_*) on the host"
        raise SSHKeyError(msg)
    return files


def agent_forwarding_available() -> bool:
    """True when ``podman build --ssh default`` can reach a host agent."""
    if sys.platform == "darwin":
        return False
    sock = os.environ.get("SSH_AUTH_SOCK", "")
    return bool(sock) and Path(sock).exists()


def build_key_ids(files: list[SSHFile]) -> list[str]:
    """Build-secret ids, one per private key, in file order."""
    return [f"ssh-key-{i}" for i, f in enumerate(f for f in files if f.private)]


def build_secret_args(files: list[SSHFile]) -> list[str]:
    private = [f for f in files if f.private]
    args: list[str] = []
    for secret_id, f in zip(build_key_ids(files), private, strict=True):
        args.extend(["--secret", f"id={secret_id},src={f.src}"])
    return args


def runtime_secret_name(uuid: str, index: int) -> str:
    return f"{uuid}-ssh-{index}"


def create_runtime_secrets(uuid: str, files: list[SSHFile]) -> None:
    for index, f in enumerate(files):
        _podman(
            "secret",
            "create",
            "--replace",
            runtime_secret_name(uuid, index),
            str(f.src),
        )


def runtime_secret_args(uuid: str, files: list[SSHFile]) -> list[str]:
    """``podman run`` flags; ``--userns=keep-id`` maps host uid/gid 1:1."""
    uid, gid = os.getuid(), os.getgid()
    args: list[str] = []
    for index, f in enumerate(files):
        target = f"{VM_CONTAINER_HOME}/.ssh/{f.name}"
        spec = f"type=mount,target={target},uid={uid},gid={gid},mode=0600"
        args.extend(["--secret", f"{runtime_secret_name(uuid, index)},{spec}"])
    return args


def remove_runtime_secrets(uuid: str) -> None:
    listed = _podman("secret", "ls", "--format", "{{.Name}}").stdout.split()
    for name in listed:
        if name.startswith(f"{uuid}-ssh-"):
            _podman("secret", "rm", name)
