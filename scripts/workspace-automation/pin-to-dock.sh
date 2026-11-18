#!/bin/bash
set -euo pipefail

# WORKSPACE_AUTOMATION_DIR overrides the location when the script is not run
# from its own path (for example through a wrapper that passes it by descriptor).
_SELF="${BASH_SOURCE[0]:-$0}"
# The shell guard runs scripts from /proc/self/fd, which hides their real path.
case "$_SELF" in /proc/self/fd/*) _SELF="${SHG_SCRIPT_PATH:-$_SELF}" ;; esac
SCRIPT_DIR="${WORKSPACE_AUTOMATION_DIR:-$(cd "$(dirname "$_SELF")" && pwd)}"
TEMPLATE_DIR="$SCRIPT_DIR/templates"
if [[ ! -x "$SCRIPT_DIR/open-workspaces.sh" ]]; then
    printf 'error: open-workspaces.sh not found in %s\n' "$SCRIPT_DIR" >&2
    exit 1
fi

# Pinning needs no workspace configuration, so this script does not load .env.
require_command() {
    local command_path
    if command_path="$(command -v "$1" 2>&1)" && [[ -n "$command_path" ]]; then
        return 0
    else
        printf 'error: required command not found: %s\n' "$1" >&2
        exit 1
    fi
}

case "$(uname -s)" in
    Darwin)
        require_command defaults
        require_command osascript
        APP_NAME="Open Workspace"
        APP_DIR="$SCRIPT_DIR/$APP_NAME.app"
        CONTENTS="$APP_DIR/Contents"
        mkdir -p "$CONTENTS/MacOS" "$CONTENTS/Resources"
        cp "$TEMPLATE_DIR/Info.plist" "$CONTENTS/Info.plist"
        cp "$TEMPLATE_DIR/launcher.sh" "$CONTENTS/MacOS/launcher"
        chmod +x "$CONTENTS/MacOS/launcher"
        defaults write com.apple.dock persistent-apps -array-add "<dict><key>tile-data</key><dict><key>file-data</key><dict><key>_CFURLString</key><string>$APP_DIR</string><key>_CFURLStringType</key><integer>0</integer></dict></dict></dict>"
        osascript -e 'tell application "Dock" to quit'
        printf 'Pinned %s to the macOS Dock.\n' "$APP_NAME"
        ;;
    Linux)
        require_command xdg-desktop-menu
        require_command gsettings
        DESKTOP_ID="open-workspace.desktop"
        DESKTOP_DIR="${XDG_DATA_HOME:-$HOME/.local/share}/applications"
        mkdir -p "$DESKTOP_DIR"
        entry="$(< "$TEMPLATE_DIR/$DESKTOP_ID")"
        entry="${entry//@SCRIPT_DIR@/$SCRIPT_DIR}"
        entry="${entry//@ICON@/${WORKSPACE_DOCK_ICON:-tabby}}"
        printf '%s\n' "$entry" > "$DESKTOP_DIR/$DESKTOP_ID"
        xdg-desktop-menu forceupdate
        printf 'Installed Open Workspace in the Linux application menu.\n'

        favorites="$(gsettings get org.gnome.shell favorite-apps)"
        if [[ "$favorites" == *"'$DESKTOP_ID'"* ]]; then
            printf 'Open Workspace is already pinned to the dock.\n'
        else
            if [[ "$favorites" == "@as []" || "$favorites" == "[]" ]]; then
                favorites="['$DESKTOP_ID']"
            else
                favorites="${favorites%]}, '$DESKTOP_ID']"
            fi
            gsettings set org.gnome.shell favorite-apps "$favorites"
            printf 'Pinned Open Workspace to the dock.\n'
        fi
        ;;
    *) printf 'error: unsupported operating system: %s\n' "$(uname -s)" >&2; exit 1 ;;
esac
