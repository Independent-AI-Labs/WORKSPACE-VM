#!/bin/bash
set -euo pipefail

oc2_wrapper_ensure_router() {
    local opencode="$1"
    shift
    local db="${OPENCODE_DB:-opencode.db}"
    local script="${_OC2_WRAPPER_DIR}/../opencode2/router/oc2-router.mjs"
    "$_OC2_NODE" "$script" ensure --db "$db" --binary "$opencode" --oc2-home "$OC2_HOME" "$@"
}

oc2_wrapper_has_attach_arg() {
    local arg
    for arg in "$@"; do
        case "$arg" in
            --server|--server=*) return 0 ;;
        esac
    done
    return 1
}

# Prints the helper's answer. A failure has already been reported and must not block launch.
oc2_wrapper_effort() {
    local router_url="$1" original_pwd="$2" agent="$3" effort="$4" mode="$5"
    shift 5
    local -a opts=(--url "$router_url" --directory "$original_pwd" --effort "$effort")
    if [[ -n "$agent" ]]; then opts+=(--agent "$agent"); fi
    if ! "$_OC2_NODE" "${_OC2_WRAPPER_DIR}/../opencode2/router/oc2-effort.mjs" "$mode" "${opts[@]}" "$@"; then
        echo "[oc2] warning: starting without a thinking effort override" >&2
    fi
}

# Splits session and model options out of the arguments, so they can be resolved once.
oc2_wrapper_split_args() {
    OC2_ARG_SESSION="" OC2_ARG_MODEL="" OC2_ARG_CONTINUE=0 OC2_ARG_REST=()
    while [[ $# -gt 0 ]]; do
        case "$1" in
            -s|--session|-m|--model)
                if [[ $# -lt 2 ]]; then echo "oc2: $1 requires a value" >&2; return 2; fi
                case "$1" in
                    -s|--session) OC2_ARG_SESSION="$2" ;;
                    *) OC2_ARG_MODEL="$2" ;;
                esac
                shift 2 ;;
            --session=*) OC2_ARG_SESSION="${1#--session=}"; shift ;;
            --model=*) OC2_ARG_MODEL="${1#--model=}"; shift ;;
            -c|--continue) OC2_ARG_CONTINUE=1; shift ;;
            --) OC2_ARG_REST+=("$@"); break ;;
            *) OC2_ARG_REST+=("$1"); shift ;;
        esac
    done
}

oc2_wrapper_effort_opts() {
    OC2_EFFORT_OPTS=()
    if [[ -n "$OC2_ARG_SESSION" ]]; then OC2_EFFORT_OPTS+=(--session "$OC2_ARG_SESSION"); fi
    if [[ -n "$OC2_ARG_MODEL" ]]; then OC2_EFFORT_OPTS+=(--model "$OC2_ARG_MODEL"); fi
    if [[ $OC2_ARG_CONTINUE -eq 1 ]]; then OC2_EFFORT_OPTS+=(--continue); fi
}

oc2_wrapper_tui_exec() {
    local opencode="$1" original_pwd="$2" agent="$3" effort="$4"
    shift 4
    if oc2_wrapper_has_attach_arg "$@"; then
        if [[ -n "$agent" ]]; then
            echo "oc2: --agent cannot be combined with --server for the TUI" >&2
            return 2
        fi
        exec "$opencode" "$@"
    fi
    local router_url sid
    router_url="$(oc2_wrapper_ensure_router "$opencode")"
    oc2_wrapper_split_args "$@"
    oc2_wrapper_effort_opts
    sid="$(oc2_wrapper_effort "$router_url" "$original_pwd" "$agent" "$effort" session "${OC2_EFFORT_OPTS[@]}")"
    local -a args=(--server "$router_url")
    if [[ -n "$sid" ]]; then
        args+=(--session "$sid")
    elif [[ -n "$OC2_ARG_SESSION" ]]; then
        args+=(--session "$OC2_ARG_SESSION")
    elif [[ $OC2_ARG_CONTINUE -eq 1 ]]; then
        args+=(--continue)
    fi
    exec "$opencode" "${args[@]}" "${OC2_ARG_REST[@]}"
}

oc2_wrapper_run_exec() {
    local opencode="$1" original_pwd="$2" agent="$3" effort="$4"
    shift 4
    if [[ "${1:-}" == "run" ]]; then shift; fi
    local -a run_args=(run)
    if [[ -n "$agent" ]]; then run_args+=(--agent "$agent"); fi
    if oc2_wrapper_has_attach_arg "$@"; then
        exec "$opencode" "${run_args[@]}" "$@"
    fi
    local router_url model
    router_url="$(oc2_wrapper_ensure_router "$opencode")"
    run_args+=(--server "$router_url")
    oc2_wrapper_split_args "$@"
    oc2_wrapper_effort_opts
    model="$(oc2_wrapper_effort "$router_url" "$original_pwd" "$agent" "$effort" model "${OC2_EFFORT_OPTS[@]}")"
    model="${model:-$OC2_ARG_MODEL}"
    if [[ -n "$model" ]]; then run_args+=(--model "$model"); fi
    if [[ -n "$OC2_ARG_SESSION" ]]; then run_args+=(--session "$OC2_ARG_SESSION"); fi
    if [[ $OC2_ARG_CONTINUE -eq 1 ]]; then run_args+=(--continue); fi
    set -- "${OC2_ARG_REST[@]}"
    exec "$opencode" "${run_args[@]}" "$@"
}
