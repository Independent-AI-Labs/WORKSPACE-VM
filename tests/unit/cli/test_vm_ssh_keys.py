"""Unit tests for vm_ssh_keys (SSH key provisioning, never in image layers)."""

from __future__ import annotations

import subprocess
from pathlib import Path

import pytest

from workspace.cli import vm_ssh_keys as sk
from workspace.types.vm import VMConfig

_PRIVATE = (
    "-----BEGIN OPENSSH PRIVATE KEY-----\nAAAA\n-----END OPENSSH PRIVATE KEY-----\n"
)


def _cfg(mode: str, files: list[str] | None = None) -> VMConfig:
    return VMConfig.model_validate(
        {"components": ["opencode"], "ssh": {"mode": mode, "files": files or []}}
    )


def _home(tmp_path: Path, files: dict[str, str]) -> Path:
    ssh = tmp_path / "home" / ".ssh"
    ssh.mkdir(parents=True)
    for name, content in files.items():
        (ssh / name).write_text(content)
    return tmp_path / "home"


class TestResolveSshFiles:
    def test_none_mode_has_no_files(self) -> None:
        assert sk.resolve_ssh_files(_cfg("none")) == []

    def test_inherit_copies_all_host_keys_config_and_known_hosts(
        self, tmp_path: Path
    ) -> None:
        home = _home(
            tmp_path,
            {
                "id_ed25519_new": _PRIVATE,
                "id_ed25519_new.pub": "ssh-ed25519 AAAA x\n",
                "config": "Host *\n",
                "known_hosts": "github.com ssh-ed25519 AAAA\n",
                "authorized_keys": "ssh-ed25519 AAAA y\n",
            },
        )
        files = sk.resolve_ssh_files(_cfg("inherit"), home=home)
        assert [(f.name, f.private) for f in files] == [
            ("id_ed25519_new", True),
            ("id_ed25519_new.pub", False),
            ("config", False),
            ("known_hosts", False),
        ]

    def test_inherit_without_private_key_fails(self, tmp_path: Path) -> None:
        home = _home(tmp_path, {"id_x.pub": "ssh-ed25519 AAAA\n", "config": ""})
        with pytest.raises(sk.SSHKeyError, match="no private key"):
            sk.resolve_ssh_files(_cfg("inherit"), home=home)

    def test_custom_detects_private_keys_by_content(self, tmp_path: Path) -> None:
        key = tmp_path / "github_deploy"
        key.write_text(_PRIVATE)
        cfg_file = tmp_path / "config"
        cfg_file.write_text("Host github.com\n")
        files = sk.resolve_ssh_files(_cfg("custom", [str(key), str(cfg_file)]))
        assert [(f.src, f.name, f.private) for f in files] == [
            (key, "github_deploy", True),
            (cfg_file, "config", False),
        ]

    def test_custom_missing_file_fails(self, tmp_path: Path) -> None:
        with pytest.raises(FileNotFoundError, match="SSH file not found"):
            sk.resolve_ssh_files(_cfg("custom", [str(tmp_path / "nope")]))

    def test_duplicate_target_names_fail(self, tmp_path: Path) -> None:
        (tmp_path / "a").mkdir()
        (tmp_path / "b").mkdir()
        (tmp_path / "a" / "id_x").write_text(_PRIVATE)
        (tmp_path / "b" / "id_x").write_text(_PRIVATE)
        paths = [str(tmp_path / "a" / "id_x"), str(tmp_path / "b" / "id_x")]
        with pytest.raises(sk.SSHKeyError, match="share a name"):
            sk.resolve_ssh_files(_cfg("custom", paths))


class TestBuildSecrets:
    def test_only_private_keys_become_build_secrets(self, tmp_path: Path) -> None:
        files = [
            sk.SSHFile(tmp_path / "k1", "k1", True),
            sk.SSHFile(tmp_path / "k1.pub", "k1.pub", False),
            sk.SSHFile(tmp_path / "k2", "k2", True),
        ]
        assert sk.build_key_ids(files) == ["ssh-key-0", "ssh-key-1"]
        assert sk.build_secret_args(files) == [
            "--secret",
            f"id=ssh-key-0,src={tmp_path / 'k1'}",
            "--secret",
            f"id=ssh-key-1,src={tmp_path / 'k2'}",
        ]

    @pytest.mark.parametrize(
        ("platform", "sock_exists", "expected"),
        [("linux", True, True), ("linux", False, False), ("darwin", True, False)],
    )
    def test_agent_forwarding_available(
        self,
        tmp_path: Path,
        monkeypatch: pytest.MonkeyPatch,
        platform: str,
        sock_exists: bool,
        expected: bool,
    ) -> None:
        sock = tmp_path / "agent.sock"
        if sock_exists:
            sock.write_text("")
        monkeypatch.setattr(sk.sys, "platform", platform)
        monkeypatch.setenv("SSH_AUTH_SOCK", str(sock))
        assert sk.agent_forwarding_available() is expected

    def test_agent_forwarding_unavailable_without_env(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        monkeypatch.setattr(sk.sys, "platform", "linux")
        monkeypatch.delenv("SSH_AUTH_SOCK", raising=False)
        assert sk.agent_forwarding_available() is False


class TestRuntimeSecrets:
    def test_create_and_remove_only_this_vms_secrets(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        calls: list[tuple[str, ...]] = []

        def _fake(*args: str) -> subprocess.CompletedProcess[str]:
            calls.append(args)
            out = "u1-ssh-0\nu1-ssh-1\nu10-ssh-0\nother\n" if args[1] == "ls" else ""
            return subprocess.CompletedProcess(args, 0, out, "")

        monkeypatch.setattr(sk, "_podman", _fake)
        files = [
            sk.SSHFile(tmp_path / "k", "k", True),
            sk.SSHFile(tmp_path / "config", "config", False),
        ]
        sk.create_runtime_secrets("u1", files)
        sk.remove_runtime_secrets("u1")
        assert calls == [
            ("secret", "create", "--replace", "u1-ssh-0", str(tmp_path / "k")),
            ("secret", "create", "--replace", "u1-ssh-1", str(tmp_path / "config")),
            ("secret", "ls", "--format", "{{.Name}}"),
            ("secret", "rm", "u1-ssh-0"),
            ("secret", "rm", "u1-ssh-1"),
        ]
