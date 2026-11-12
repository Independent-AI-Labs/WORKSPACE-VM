#!/usr/bin/env bash
# Resolve the canonical model-weights root.
#
# Single source: WS_MODELS_DIR when set, else the DATAOPS fast-storage seam.
# Fails closed when the resolved directory is missing - never falls back to the
# checkout (which lives on encrypted storage).
set -euo pipefail

if [ -n "${WS_MODELS_DIR:-}" ]; then
    root="$WS_MODELS_DIR"
else
    script_path="${SHG_SCRIPT_PATH:-${BASH_SOURCE[0]}}"
    script_dir="$(cd "$(dirname "$script_path")" && pwd)"
    repo_root="$(cd "$script_dir/../../.." && pwd)"
    storage_lib="$repo_root/projects/WORKSPACE-DATAOPS/scripts/storage/lib-storage.sh"
    if [ ! -f "$storage_lib" ]; then
        printf 'error: storage seam missing: %s\n' "$storage_lib" >&2
        printf 'hint: sync projects/WORKSPACE-DATAOPS (make ensure-repos)\n' >&2
        exit 1
    fi
    # shellcheck source=../../../projects/WORKSPACE-DATAOPS/scripts/storage/lib-storage.sh
    source "$storage_lib" || exit 1
    fast_root="$(storage_fast_root)" || exit 1
    root="$fast_root/models"
fi

if [ ! -d "$root" ]; then
    printf 'error: models root not found: %s\n' "$root" >&2
    printf 'hint: run WORKSPACE-DATAOPS fast-storage migration\n' >&2
    exit 1
fi

printf '%s\n' "$root"