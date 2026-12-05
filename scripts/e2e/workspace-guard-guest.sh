#!/usr/bin/env bash
# Authoritative WORKSPACE-GUARD E2E inside a bare QEMU Linux guest.
# Mutates guest / only. Requires root. See WORKSPACE-VM SPEC-VM-HYPERVISOR §12.
set -euo pipefail

if [[ "$(id -u)" -ne 0 ]]; then
    echo "ERROR: e2e-guest.sh requires root inside the QEMU guest" >&2
    exit 1
fi

_WORKSPACE_ROOT="${WORKSPACE_ROOT:-/opt/workspace}"
_PROJECTS="${_WORKSPACE_ROOT}/projects"
_GUARD_ROOT="${_PROJECTS}/WORKSPACE-GUARD"
_CI_ROOT="${_PROJECTS}/WORKSPACE-CI"

if [[ ! -x "${_CI_ROOT}/scripts/install-system-deps" ]]; then
    echo "ERROR: WORKSPACE-CI not found at ${_CI_ROOT}" >&2
    exit 1
fi

if [[ ! -f "${_GUARD_ROOT}/scripts/install-git-guard" ]]; then
    echo "ERROR: WORKSPACE-GUARD not found at ${_GUARD_ROOT}" >&2
    exit 1
fi

if [[ ! -e /projects ]]; then
    ln -s "${_PROJECTS}" /projects
    echo "Linked /projects -> ${_PROJECTS}"
fi

cd "${_GUARD_ROOT}"

if [[ ! -x /usr/bin/setfacl ]]; then
    echo "==> QEMU guest: installing acl prerequisite from staged tools..."
    if [[ ! -d /tmp/acl-stage ]]; then
        echo "ERROR: acl tools not staged at /tmp/acl-stage (guest is offline)" >&2
        exit 1
    fi
    install -m 0755 -o root -g root /tmp/acl-stage/setfacl /usr/bin/setfacl
    install -m 0755 -o root -g root /tmp/acl-stage/getfacl /usr/bin/getfacl
    if [[ ! -e /usr/lib/x86_64-linux-gnu/libacl.so.1 ]]; then
        install -m 0644 -o root -g root /tmp/acl-stage/libacl.so.1 \
            /usr/lib/x86_64-linux-gnu/libacl.so.1
    fi
fi

echo "==> QEMU guest: installing shell guard prerequisite..."
# The guest has no published release: it tests the tree under test. Install
# and uninstall therefore run the checkout scripts directly, the same model
# e2e-host-exec.sh uses for the git guard. guard-root-exec is gone (HG-16)
# and guard-release-exec refuses without a published immutable release.
make build-shell-guard
CI_DIR="${_CI_ROOT}" WORKSPACE_GUARD_ROOT="${_GUARD_ROOT}" \
    bash "${_GUARD_ROOT}/scripts/install-shell-guard"

echo "==> QEMU guest: host-exec E2E (authoritative)..."
bash scripts/podman/e2e-host-exec.sh

echo "==> QEMU guest: uninstalling shell guard prerequisite..."
CI_DIR="${_CI_ROOT}" WORKSPACE_GUARD_ROOT="${_GUARD_ROOT}" \
    bash "${_GUARD_ROOT}/scripts/uninstall-shell-guard"

echo "==> guest: shell-guard E2E (authoritative)..."
bash /opt/workspace/scripts/e2e/workspace-guard-shell-guest.sh

echo "==> QEMU guest E2E complete"
