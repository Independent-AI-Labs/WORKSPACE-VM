#!/bin/bash
set -euo pipefail

_SELF="${BASH_SOURCE[0]:-$0}"
# The shell guard runs scripts from /proc/self/fd, which hides their real path.
case "$_SELF" in /proc/self/fd/*) _SELF="${SHG_SCRIPT_PATH:-$_SELF}" ;; esac
SCRIPT_DIR="${WORKSPACE_AUTOMATION_DIR:-$(cd "$(dirname "$_SELF")" && pwd)}"
source "$SCRIPT_DIR/common.sh" || exit 1
require_command awk

mkdir -p "$CONFIG_DIR"

# WORKSPACE_TABS: space-separated "name=path" entries, in tab order.
# path "ssh" opens an SSH session; any other path is relative to WORKSPACE_BASE_DIR.
NAMES=()
TARGETS=()
for entry in $WORKSPACE_TABS; do
    name="${entry%%=*}"
    target="${entry#*=}"
    if [[ -z "$name" || "$entry" != *=* ]]; then
        printf 'error: bad WORKSPACE_TABS entry: %s (expected name=path)\n' "$entry" >&2
        exit 1
    fi
    if [[ "$target" != ssh ]]; then
        target="$WORKSPACE_BASE_DIR/$target"
        target="${target%/.}"
        if [[ ! -d "$target" ]]; then
            printf 'error: tab %s: directory not found: %s\n' "$name" "$target" >&2
            exit 1
        fi
    fi
    NAMES+=("$name")
    TARGETS+=("$target")
done
(( ${#NAMES[@]} > 0 )) || { printf 'error: WORKSPACE_TABS is empty\n' >&2; exit 1; }

fragment="$(mktemp)"
trap 'rm -f "$fragment" "$CONFIG_FILE.new"' EXIT
{
    printf 'profiles:\n'
    for index in "${!NAMES[@]}"; do
        name="${NAMES[$index]}"
        target="${TARGETS[$index]}"
        printf '  - name: %s\n' "$(yaml_quote "$name")"
        printf '    id: %s\n' "$(yaml_quote "local:custom:$(profile_id "$name")")"
        printf '    type: local\n    disableDynamicTitle: true\n    options:\n'
        if [[ "$target" == ssh ]]; then
            # SSH tab: the user types the password.
            printf '      command: %s\n      args:\n' "$(yaml_quote "$SCRIPT_DIR/run-ssh.sh")"
            printf '        - %s\n' "$(yaml_quote "$WORKSPACE_BASE_DIR")"
            cwd=null
        else
            # Local shell opened in the tab's directory.
            printf '      command: %s\n      args:\n        - %s\n' "$(yaml_quote "${SHELL:-/bin/bash}")" "'-l'"
            cwd="$(yaml_quote "$target")"
        fi
        printf '      env: {}\n      cwd: %s\n      width: null\n      height: null\n      shellType: null\n      pauseAfterExit: false\n      runAsAdministrator: false\n' "$cwd"
    done
} > "$fragment"

if [[ -f "$CONFIG_FILE" ]]; then
    cp "$CONFIG_FILE" "$CONFIG_FILE.bak.$(date '+%Y%m%d%H%M%S')"
    awk -v fragment="$fragment" '
        function emit() { while ((getline line < fragment) > 0) print line; close(fragment) }
        /^profiles:[[:space:]]*(\[|\{|$)/ { if (!done) { emit(); done = 1 }; skip = 1; next }
        skip && /^[A-Za-z_]/ { skip = 0 }
        skip { next }
        { print }
        END { if (!done) emit() }
    ' "$CONFIG_FILE" > "$CONFIG_FILE.new"
else
    cp "$fragment" "$CONFIG_FILE.new"
fi
mv "$CONFIG_FILE.new" "$CONFIG_FILE"

printf '%s\n' "${NAMES[@]}" > "$PROFILES_FILE"
printf 'Wrote %d Tabby profiles to %s\n' "${#NAMES[@]}" "$CONFIG_FILE"
