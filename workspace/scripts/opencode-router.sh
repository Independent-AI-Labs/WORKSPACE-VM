oc_wrapper_session_arg() {
    # Echo the first ses_* argument, or nothing.
    local arg
    for arg in "$@"; do
        if [[ "$arg" =~ ^ses_[A-Za-z0-9]+$ ]]; then
            printf '%s\n' "$arg"
            return 0
        fi
    done
    return 1
}

oc_wrapper_ensure_router() {
    local opencode="$1"
    local node_bin
    node_bin="$(dirname "$opencode")/node"
    if [[ ! -x "$node_bin" ]]; then
        printf 'oc: node must live beside opencode at %s\n' "$node_bin" >&2
        return 1
    fi
    local db="${OPENCODE_DB:-opencode.db}"
    "$node_bin" "${_OC_WRAPPER_DIR}/oc-session-router.mjs" ensure --db "$db" --opencode "$opencode"
}

oc_wrapper_has_raw_flag() {
    local arg
    for arg in "$@"; do
        case "$arg" in
            --help|-h|--version|-V|--attach|--attach=*)
                return 0
                ;;
        esac
    done
    return 1
}

oc_wrapper_has_attach_arg() {
    local arg
    for arg in "$@"; do
        case "$arg" in
            --attach|--attach=*) return 0 ;;
        esac
    done
    return 1
}

oc_wrapper_attach_exec() {
    local opencode="$1"
    local original_pwd="$2"
    local agent="$3"
    shift 3
    local router_url
    router_url="$(oc_wrapper_ensure_router "$opencode")"
    local -a attach_args=(attach "$router_url" --dir "$original_pwd")
    if [[ -n "$agent" ]]; then
        attach_args+=(--agent "$agent")
    fi
    exec "$opencode" "${attach_args[@]}" "$@"
}

oc_wrapper_run_exec() {
    local opencode="$1"
    local original_pwd="$2"
    local agent="$3"
    local effort="$4"
    shift 4
    local -a run_args=(run --dir "$original_pwd")
    if [[ -n "$agent" ]]; then
        run_args+=(--agent "$agent")
    fi
    if ! oc_wrapper_has_variant_arg "$@"; then
        run_args+=(--variant "$effort")
    fi
    if ! oc_wrapper_has_attach_arg "$@"; then
        local router_url
        router_url="$(oc_wrapper_ensure_router "$opencode")"
        run_args+=(--attach "$router_url")
    fi
    exec "$opencode" "${run_args[@]}" "$@"
}
