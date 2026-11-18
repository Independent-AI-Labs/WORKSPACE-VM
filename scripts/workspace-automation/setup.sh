#!/bin/bash
# One-time setup. Safe to rerun: an existing .env is kept.
set -euo pipefail

if [[ "$EUID" -eq 0 ]]; then
    printf 'error: run setup as your desktop user, not root.\n' >&2
    printf 'The dock and Tabby config belong to that user. Try: su - agent\n' >&2
    exit 1
fi

_SELF="${BASH_SOURCE[0]:-$0}"
# The shell guard runs scripts from /proc/self/fd, which hides their real path.
case "$_SELF" in /proc/self/fd/*) _SELF="${SHG_SCRIPT_PATH:-$_SELF}" ;; esac
SCRIPT_DIR="${WORKSPACE_AUTOMATION_DIR:-$(cd "$(dirname "$_SELF")" && pwd)}"
ENV_FILE="${WORKSPACE_AUTOMATION_ENV_FILE:-$SCRIPT_DIR/.env}"
export WORKSPACE_AUTOMATION_DIR="$SCRIPT_DIR"

if [[ -f "$ENV_FILE" ]]; then
    printf 'Keeping existing %s\n' "$ENV_FILE"
else
    cp "$SCRIPT_DIR/.env.example" "$ENV_FILE"
    chmod 600 "$ENV_FILE"
    printf 'Created %s (user: admin). Edit it to change the host.\n' "$ENV_FILE"
fi

"$SCRIPT_DIR/sync-tabby-profiles.sh"
"$SCRIPT_DIR/pin-to-dock.sh"
printf 'Setup done. Click "Open Workspace" in the dock.\n'
