#!/usr/bin/env bash
set -euo pipefail
SCRIPT_SOURCE="${BASH_SOURCE[0]:-$0}"
case "$SCRIPT_SOURCE" in
    /proc/self/fd/*) SCRIPT_SOURCE="${SHG_SCRIPT_PATH:-$SCRIPT_SOURCE}" ;;
esac
SCRIPT_DIR="$(cd "$(dirname "$SCRIPT_SOURCE")" && pwd)"
WORKSPACE_ROOT="$(cd "${SCRIPT_DIR}/../../.." && pwd)"
BOOT_DIR="${BOOT_LINUX_DIR:-${WORKSPACE_ROOT}/.boot-linux}"
BOOT_BIN="${BOOT_DIR}/bin"
# Node/npm come from the sealed WORKSPACE-CI boot dir (the `node` component
# provisions them there). One explicit, configurable source, no alternate.
CI_DIR="${CI_DIR:-/opt/workspace-ci}"
if [[ "$(uname -s)" == "Darwin" ]]; then
    NODE_BIN="${CI_DIR}/.boot-macos/node-env/bin"
else
    NODE_BIN="${CI_DIR}/.boot-linux/node-env/bin"
fi
NPM="${NODE_BIN}/npm"

if [[ "$(id -u)" == "0" ]]; then
    echo "ERROR: local OpenCode installation must run as the checkout owner, not root" >&2
    exit 1
fi
if [[ -e "$BOOT_DIR" && ! -O "$BOOT_DIR" ]]; then
    echo "ERROR: checkout boot directory is not owned by the current user: $BOOT_DIR" >&2
    exit 1
fi
if [[ ! -w "$BOOT_DIR" || ! -w "$BOOT_BIN" ]]; then
    echo "ERROR: checkout boot directory is not writable: $BOOT_DIR" >&2
    exit 1
fi

if [[ ! -x "$NPM" ]]; then
    echo "ERROR: npm not found at ${NPM}. Run 'make core' first." >&2
    exit 1
fi

PATH="${NODE_BIN}:${BOOT_BIN}:${PATH}" "$NPM" install --prefix "$BOOT_DIR" opencode-ai@latest
ln -sfn ../node_modules/.bin/opencode "${BOOT_BIN}/opencode"

if [[ ! -x "${BOOT_BIN}/opencode" ]]; then
    echo "ERROR: opencode binary not found after install" >&2
    exit 1
fi

echo "opencode $(PATH="${NODE_BIN}:${BOOT_BIN}:${PATH}" "${BOOT_BIN}/opencode" --version)"
