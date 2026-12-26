#!/bin/bash
set -euo pipefail

# The variant itself is chosen in opencode2/router/oc2-effort.mjs, where the model list is known.
oc2_wrapper_requested_effort() {
    local requested="${OC_THINKING_EFFORT:-low}"
    case "$requested" in
        off|none) printf 'low\n' ;;
        *) printf '%s\n' "$requested" ;;
    esac
}
