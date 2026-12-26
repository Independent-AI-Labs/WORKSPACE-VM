"""Unit tests for VM Jinja2 templates."""

from __future__ import annotations

from collections.abc import Mapping
from pathlib import Path

import yaml
from jinja2 import Environment, FileSystemLoader

from workspace.cli.vm_provision_spec import (
    build_provision_spec,
    guest_boot_node_commands,
    install_ci_command,
    staging_commands,
)
from workspace.types.vm import (
    VM_CONTAINER_HOME,
    VM_CONTAINER_USER,
    VM_INSTALL_ROOT,
    VMConfig,
    VMCredentialsConfig,
    VMNetworkConfig,
    VMSecurityConfig,
    VMSSHConfig,
)

VmTemplateValue = (
    str
    | bool
    | VMConfig
    | VMSecurityConfig
    | VMCredentialsConfig
    | VMSSHConfig
    | VMNetworkConfig
)

_TEMPLATES_DIR = Path("workspace/scripts/templates")


def _env() -> Environment:
    return Environment(
        loader=FileSystemLoader(str(_TEMPLATES_DIR)),
        lstrip_blocks=True,
        trim_blocks=True,
    )


def _base_ctx(cfg: VMConfig, **extra: VmTemplateValue) -> Mapping[str, VmTemplateValue]:
    ctx: dict[str, VmTemplateValue] = {
        "security": cfg.security,
        "credentials": cfg.credentials,
        "ssh": cfg.ssh,
        "network": cfg.network,
        "traefik_enabled": False,
        "network_enabled": False,
        "openvpn_enabled": False,
        "password": "test-pw",
        "container_user": VM_CONTAINER_USER,
        "container_home": VM_CONTAINER_HOME,
        "container_install_root": VM_INSTALL_ROOT,
        "policy": cfg.network.policy,
        "proxy_url": cfg.network.proxy_url,
        "container_uid": "1000",
        "build_ssh_agent": False,
        "build_ssh_key_ids": [],
        "vm_install_defaults": ".vms/test-uuid/vm-install-defaults.yaml",
        "vm_install_aux_defaults": ".vms/test-uuid/vm-install-aux-defaults.yaml",
        "guest_install_defaults": "/tmp/install-defaults.yaml",
        "guest_aux_defaults": "/tmp/install-aux-defaults.yaml",
        "workspace_stage_commands": staging_commands(
            build_provision_spec(cfg.components),
            "/mnt/workspace-src",
            VM_INSTALL_ROOT,
            sudo=False,
        ),
        "install_ci_command": install_ci_command(
            "/tmp/install-defaults.yaml",
            "/tmp/install-aux-defaults.yaml",
            VM_INSTALL_ROOT,
        ),
        "guest_boot_node_commands": " && ".join(
            guest_boot_node_commands(VM_INSTALL_ROOT)
        ),
        "vm_opencode_json": ".vms/test-uuid/vm-opencode.json",
        "vm_opencode_service": ".vms/test-uuid/vm-opencode.service",
        "vm_traefik_service": ".vms/test-uuid/vm-traefik.service",
        "vm_traefik_static": ".vms/test-uuid/vm-traefik-static.yml",
        "vm_traefik_dynamic": ".vms/test-uuid/vm-traefik-dynamic.yml",
        "vm_workspace_network_service": ".vms/test-uuid/vm-workspace-network.service",
        "vm_openvpn_service": ".vms/test-uuid/vm-openvpn.service",
    }
    ctx.update(extra)
    return ctx


def _render(template_name: str, context: Mapping[str, VmTemplateValue]) -> str:
    return _env().get_template(template_name).render(context)


class TestDockerfileTemplate:
    def test_renders_minimal_config(self) -> None:
        cfg = VMConfig.model_validate(
            {"components": ["uv", "python", "node", "opencode"]}
        )
        result = _render("Dockerfile.vm.j2", _base_ctx(cfg))
        assert "FROM ubuntu:24.04" in result
        assert "systemctl enable opencode.service" in result
        assert "traefik.service" not in result
        assert "workspace-network.service" not in result
        assert "curl -skf https://localhost:443/" in result
        assert 'ENTRYPOINT ["/lib/systemd/systemd"]' in result

    def test_renders_full_config(self) -> None:
        cfg = VMConfig.model_validate(
            {
                "components": ["uv", "python", "node", "opencode", "traefik"],
                "network": {"mode": "bridge", "policy": "internet"},
                "security": {"cap_add": ["NET_ADMIN"]},
            }
        )
        result = _render(
            "Dockerfile.vm.j2",
            _base_ctx(
                cfg,
                traefik_enabled=True,
                network_enabled=True,
                certs=".vms/test/certs/",
            ),
        )
        assert "systemctl enable opencode.service" in result
        assert "systemctl enable traefik.service" in result
        assert "systemctl enable workspace-network.service" in result

    def test_bootstrap_order_and_users(self) -> None:
        cfg = VMConfig.model_validate({"components": ["opencode"]})
        result = _render("Dockerfile.vm.j2", _base_ctx(cfg))
        stage = result.index("RUN test -f /mnt/workspace-src/Makefile")
        ci_copy = result.index(
            "RUN test -x /mnt/workspace-ci/scripts/install-system-deps"
        )
        assert "/mnt/workspace-ci/ /opt/workspace-ci/" in result
        init_system = result.index("RUN make init-system")
        to_user = result.index(f"USER {VM_CONTAINER_USER}")
        install = result.index(
            "make install-ci INSTALL_DEFAULTS=/tmp/install-defaults.yaml "
            "AUX_DEFAULTS=/tmp/install-aux-defaults.yaml WORKSPACE_REPOS_STAGED=1"
        )
        to_root = result.index("USER root")
        enable = result.index("systemctl enable opencode.service")
        assert stage < ci_copy < init_system < to_user < install < to_root < enable
        assert "COPY workspace/" not in result
        assert (
            "COPY --chown=workspace:workspace "
            ".vms/test-uuid/vm-install-aux-defaults.yaml /tmp/install-aux-defaults.yaml"
        ) in result
        assert "RUN make init &&" not in result
        assert "OPENCODE_SERVER_PASSWORD" not in result
        assert "test-pw" not in result
        assert f"useradd -m -u 1000 -s /bin/bash {VM_CONTAINER_USER}" in result
        # ubuntu:24.04's default UID-1000 user must be removed first.
        assert "userdel -r ubuntu" in result

    def test_no_ssh_key_ever_copied_into_a_layer(self) -> None:
        for mode, files in (("inherit", []), ("custom", ["~/.ssh/id_ed25519"])):
            cfg = VMConfig.model_validate(
                {"components": ["opencode"], "ssh": {"mode": mode, "files": files}}
            )
            result = _render(
                "Dockerfile.vm.j2",
                _base_ctx(cfg, build_ssh_agent=True, build_ssh_key_ids=["ssh-key-0"]),
            )
            copies = [ln for ln in result.splitlines() if ln.startswith("COPY")]
            assert not any(".ssh" in ln or "ssh_key" in ln for ln in copies)
            assert "--mount=type=ssh,uid=1000 " in result
            assert "--mount=type=secret,id=ssh-key-0,uid=1000,mode=0400" in result


class TestOpenCodeService:
    def test_password_embedded(self) -> None:
        cfg = VMConfig.model_validate({"components": ["opencode"]})
        result = _render("systemd-opencode.service.j2", _base_ctx(cfg))
        assert "OPENCODE_SERVER_PASSWORD=test-pw" in result

    def test_workspace_root_set_for_router(self) -> None:
        cfg = VMConfig.model_validate({"components": ["opencode"]})
        result = _render("systemd-opencode.service.j2", _base_ctx(cfg))
        assert f"Environment=WORKSPACE_ROOT={VM_INSTALL_ROOT}\n" in result

    def test_traefik_before_clause(self) -> None:
        result = _render(
            "systemd-opencode.service.j2",
            _base_ctx(
                VMConfig.model_validate({"components": ["opencode"]}),
                traefik_enabled=True,
            ),
        )
        assert "Before=traefik.service" in result

    def test_no_traefik_before_when_disabled(self) -> None:
        cfg = VMConfig.model_validate({"components": ["opencode"]})
        result = _render("systemd-opencode.service.j2", _base_ctx(cfg))
        assert "Before=traefik.service" not in result


class TestTraefikConfigs:
    def test_static_config_minimal(self) -> None:
        result = _render("traefik-static.yml.j2", {})
        parsed = yaml.safe_load(result)
        assert parsed["entryPoints"]["websecure"]["address"] == ":443"

    def test_dynamic_config_minimal(self) -> None:
        result = _render("traefik-dynamic.yml.j2", {})
        parsed = yaml.safe_load(result)
        servers = parsed["http"]["services"]["opencode"]["loadBalancer"]["servers"]
        assert servers[0]["url"] == "http://127.0.0.1:4096"


class TestNetworkService:
    def test_proxy_policy(self) -> None:
        ctx: dict[str, str] = {"policy": "proxy", "proxy_url": "http://proxy:3128"}
        result = _render("systemd-workspace-network.service.j2", ctx)
        assert "WORKSPACE_PROXY_URL=http://proxy:3128" in result


class TestOpenVPNHostLaunchd:
    def test_persist_disabled_by_default(self) -> None:
        ctx = {
            "openvpn_binary": "/opt/workspace/.boot-macos/bin/openvpn",
            "vpn_config": "/cfg/client.ovpn",
            "vpn_auth": "",
            "log_path": "/var/log/workspace/openvpn.log",
            "run_at_load": False,
            "keep_alive": False,
        }
        result = _render("launchd-openvpn-client.plist.j2", ctx)
        assert "<false/>" in result
        assert "RunAtLoad" in result

    def test_persist_enabled(self) -> None:
        ctx = {
            "openvpn_binary": "/opt/workspace/.boot-macos/bin/openvpn",
            "vpn_config": "/cfg/client.ovpn",
            "vpn_auth": "/cfg/auth.txt",
            "log_path": "/var/log/workspace/openvpn.log",
            "run_at_load": True,
            "keep_alive": True,
        }
        result = _render("launchd-openvpn-client.plist.j2", ctx)
        persist_true_tags = 2
        assert result.count("<true/>") >= persist_true_tags
        assert "auth.txt" in result


class TestOpenVPNService:
    def test_uses_workspace_install_root(self) -> None:
        ctx = _base_ctx(
            VMConfig.model_validate({"components": ["opencode", "openvpn"]}),
            vpn_auth="vm/auth.txt",
        )
        result = _render("systemd-openvpn.service.j2", ctx)
        assert f"{VM_INSTALL_ROOT}/.boot-linux/bin/openvpn" in result
        assert "/etc/openvpn/auth.txt" in result
        assert "workspace-network.service" in result


class TestTemplateExists:
    def test_all_templates_present(self) -> None:
        expected = [
            "Dockerfile.vm.j2",
            "systemd-opencode.service.j2",
            "systemd-workspace-network.service.j2",
            "systemd-traefik.service.j2",
            "systemd-openvpn.service.j2",
            "systemd-openvpn-client.service.j2",
            "launchd-openvpn-client.plist.j2",
            "traefik-static.yml.j2",
            "traefik-dynamic.yml.j2",
        ]
        for name in expected:
            assert (_TEMPLATES_DIR / name).exists(), f"missing template: {name}"
