#!/bin/bash
set -euo pipefail

_SELF="${BASH_SOURCE[0]:-$0}"
# The shell guard runs scripts from /proc/self/fd, which hides their real path.
case "$_SELF" in /proc/self/fd/*) _SELF="${SHG_SCRIPT_PATH:-$_SELF}" ;; esac
SCRIPT_DIR="${WORKSPACE_AUTOMATION_DIR:-$(cd "$(dirname "$_SELF")" && pwd)}"
source "$SCRIPT_DIR/common.sh" || exit 1

log() { printf '[%s] %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$*"; }
mkdir -p "$(dirname "$LOG_FILE")"
exec > >(tee -a "$LOG_FILE") 2>&1
log "========== launch =========="

if [[ ! -s "$PROFILES_FILE" ]]; then
    log "error: profile list missing; run $SCRIPT_DIR/setup.sh in a terminal"
    exit 1
fi

case "$(uname -s)" in
    Darwin)
        open -a "$WORKSPACE_TABBY_COMMAND"
        opener=(open)
        ;;
    Linux)
        require_command "$WORKSPACE_TABBY_COMMAND"
        "$WORKSPACE_TABBY_COMMAND" >> "$LOG_FILE" 2>&1 &
        opener=(xdg-open)
        require_command "${opener[0]}"
        ;;
    *) printf 'error: unsupported operating system: %s\n' "$(uname -s)" >&2; exit 1 ;;
esac

sleep 2
opened=0
while IFS= read -r name; do
    [[ -n "$name" ]] || continue
    "${opener[@]}" "tabby://profile?profileName=$name"
    log "opened tab: $name"
    opened=$((opened + 1))
    sleep 1
done < "$PROFILES_FILE"
log "opened $opened workspace tabs"
