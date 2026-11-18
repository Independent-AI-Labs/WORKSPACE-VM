#!/bin/bash
set -euo pipefail

_SELF="${BASH_SOURCE[0]:-$0}"
# The shell guard runs scripts from /proc/self/fd, which hides their real path.
case "$_SELF" in /proc/self/fd/*) _SELF="${SHG_SCRIPT_PATH:-$_SELF}" ;; esac
SCRIPT_DIR="${WORKSPACE_AUTOMATION_DIR:-$(cd "$(dirname "$_SELF")" && pwd)}"
source "$SCRIPT_DIR/common.sh" || exit 1

DIRECTORY="${1:?usage: run-ssh.sh <directory>}"
require_command ssh

# SSH prompts for the password itself; nothing is typed automatically.
exec ssh -t -p "$WORKSPACE_SSH_PORT" "$(ssh_target)" \
    "cd $(printf '%q' "$DIRECTORY") && exec \$SHELL -l"
