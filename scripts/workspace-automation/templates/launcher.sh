#!/bin/bash
# Installed as "Open Workspace.app/Contents/MacOS/launcher" next to open-workspaces.sh.
set -euo pipefail

LAUNCHER_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
exec "$LAUNCHER_DIR/../../../open-workspaces.sh"
