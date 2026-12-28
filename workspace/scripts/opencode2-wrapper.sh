#!/bin/bash
set -euo pipefail

_OC2_WRAPPER_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
_OC2_NODE="${WORKSPACE_ROOT}/.boot-linux/bin/node"
OC2_HOME="${OC2_HOME:-${HOME}/.opencode2}"
OC2_CONFIG_DIR="${OC2_HOME}/config/opencode"
OC2_DATA_ROOT="${OC2_HOME}/data/opencode"
OC2_STATE_ROOT="${OC2_HOME}/state/opencode"
OC2_CACHE_ROOT="${OC2_HOME}/cache/opencode"
OC2_RUN_ROOT="${OC2_HOME}/run"

oc2_wrapper_guard_home() {
    if [[ -z "$OC2_HOME" || "$OC2_HOME" == "/" ]]; then
        echo "oc2: refusing invalid OC2_HOME: '$OC2_HOME'" >&2
        return 1
    fi
    local v1_config="${XDG_CONFIG_HOME:-${HOME}/.config}/opencode"
    local v1_data="${XDG_DATA_HOME:-${HOME}/.local/share}/opencode"
    local v1_state="${XDG_STATE_HOME:-${HOME}/.local/state}/opencode"
    local resolved
    resolved="$(realpath -m "$OC2_HOME")"
    local bad
    for bad in "$v1_config" "$v1_data" "$v1_state"; do
        resolved="$(realpath -m "$OC2_HOME")"
        if [[ "$resolved" == "$(realpath -m "$bad")" || "$resolved" == "$(realpath -m "$bad")"/* ]]; then
            echo "oc2: OC2_HOME resolves under V1 root: $bad" >&2
            return 1
        fi
    done
}

oc2_wrapper_prepare_home() {
    oc2_wrapper_guard_home
    mkdir -p "$OC2_HOME" "$OC2_CONFIG_DIR" "$OC2_DATA_ROOT" "$OC2_STATE_ROOT" "$OC2_CACHE_ROOT" "$OC2_RUN_ROOT" "$OC2_HOME/logs"
    chmod 700 "$OC2_HOME"
    local owner
    owner="$(stat -c '%u' "$OC2_HOME")"
    if [[ "$owner" != "$(id -u)" ]]; then
        echo "oc2: OC2_HOME is owned by uid $owner; expected $(id -u): $OC2_HOME" >&2
        return 1
    fi
    local mode
    mode="$(stat -c '%a' "$OC2_HOME")"
    if [[ "$mode" != "700" && "$mode" != "755" ]]; then
        echo "oc2: OC2_HOME has unsafe mode $mode; chmod 700 $OC2_HOME" >&2
        return 1
    fi
}

oc2_wrapper_export_env() {
    export OC2_HOME
    export XDG_CONFIG_HOME="${OC2_HOME}/config"
    export XDG_DATA_HOME="${OC2_HOME}/data"
    export XDG_STATE_HOME="${OC2_HOME}/state"
    export XDG_CACHE_HOME="${OC2_HOME}/cache"
    export XDG_RUNTIME_DIR="${OC2_HOME}/run"
    export OPENCODE_CONFIG_DIR="$OC2_CONFIG_DIR"
    export OPENCODE_DISABLE_AUTOUPDATE=1
    local password_file="${OC2_RUN_ROOT}/server-password"
    if [[ ! -s "$password_file" ]]; then
        if openssl_bin="$(command -v openssl)"; then
            "$openssl_bin" rand -hex 24 > "$password_file"
        else
            printf '%s\n' "oc2-$(id -u)-$(date +%s)-$$" > "$password_file"
        fi
        chmod 600 "$password_file"
    fi
    export OPENCODE_PASSWORD="$(< "$password_file")"
}

oc2_wrapper_welcome() {
    local welcome_file="${OC2_CONFIG_DIR}/workspace-environment.md"
    if [[ -s "$welcome_file" ]]; then
        cat "$welcome_file"
    else
        printf '%s\n' 'WORKSPACE-VM workspace (OpenCode 2)'
    fi
}

oc2_wrapper_config_file() {
    if [[ -f "${OC2_CONFIG_DIR}/opencode.jsonc" ]]; then
        printf '%s\n' "${OC2_CONFIG_DIR}/opencode.jsonc"
    elif [[ -f "${OC2_CONFIG_DIR}/opencode.json" ]]; then
        printf '%s\n' "${OC2_CONFIG_DIR}/opencode.json"
    else
        printf '%s\n' "${OC2_CONFIG_DIR}/opencode.jsonc"
    fi
}

oc2_wrapper_prepare() {
    local workspace_root="$1"
    local src="${workspace_root}/workspace/opencode2/config"
    oc2_wrapper_prepare_home
    if [[ -f "${workspace_root}/.env" ]]; then
        set -a
        # shellcheck disable=SC1091
        source "${workspace_root}/.env" || exit 1
        set +a
    fi
    oc2_wrapper_export_env
    local welcome
    welcome="$(oc2_wrapper_welcome)"
    printf '%s\n' "$welcome" > "${OC2_CONFIG_DIR}/workspace-environment.md"
    if [[ ! -f "${OC2_CONFIG_DIR}/opencode.jsonc" && ! -f "${OC2_CONFIG_DIR}/opencode.json" ]]; then
        cp "${src}/opencode.jsonc" "${OC2_CONFIG_DIR}/opencode.jsonc"
    fi
    if [[ ! -f "${OC2_CONFIG_DIR}/system-instruction.md" ]]; then
        cp "${src}/system-instruction.template.md" "${OC2_CONFIG_DIR}/system-instruction.md"
    fi
    mkdir -p "${OC2_CONFIG_DIR}/agents"
    cp "${src}/agents/answer.md" "${OC2_CONFIG_DIR}/agents/answer.md"
    oc2_wrapper_apply_policy "${workspace_root}/workspace/config/opencode/policy.json"
}

# Commands that bypass the router get the settings the router enforces.
oc2_wrapper_apply_policy() {
    local settings line
    settings="$("$_OC2_NODE" "${_OC2_WRAPPER_DIR}/oc-policy.mjs" "$1" 2)" || return 1
    unset OPENCODE_ENABLE_EXA
    while IFS= read -r line; do
        export "${line?}"
    done <<< "$settings"
}

source "${_OC2_WRAPPER_DIR}/opencode-context.sh" || exit 1
source "${_OC2_WRAPPER_DIR}/opencode2-shard.sh" || exit 1
source "${_OC2_WRAPPER_DIR}/opencode2-thinking.sh" || exit 1
source "${_OC2_WRAPPER_DIR}/opencode2-mod.sh" || exit 1
source "${_OC2_WRAPPER_DIR}/opencode2-router.sh" || exit 1

oc2_wrapper_dispatch() {
    local opencode="$1"
    local original_pwd="$2"
    local db="" has_db=0 mono=0 direct=0
    local set_ctx_spec="" set_ctx_size="" persist_ctx=0
    local set_mod_spec="" run_mod=0 run_mod_force=0
    local agent=""
    local -a args=()
    shift 2

    while [[ $# -gt 0 ]]; do
        case "$1" in
            --mono) mono=1; shift ;;
            --set-ctx)
                if [[ $# -lt 3 ]]; then echo "oc2: --set-ctx requires <provider>/<model> <size>" >&2; return 2; fi
                set_ctx_spec="$2"; set_ctx_size="$3"; shift 3 ;;
            --set-mod|--set-mod-list)
                if [[ $# -lt 2 ]]; then echo "oc2: $1 requires <provider>/<model>[,...]" >&2; return 2; fi
                set_mod_spec="$2"; shift 2 ;;
            --persist) persist_ctx=1; shift ;;
            --run-mod) run_mod=1; shift ;;
            --run-mod-force) run_mod=1; run_mod_force=1; shift ;;
            --agent)
                if [[ $# -lt 2 || -z "$2" ]]; then echo "oc2: --agent requires a non-empty name" >&2; return 2; fi
                agent="$2"; shift 2 ;;
            --agent=*)
                agent="${1#--agent=}"
                if [[ -z "$agent" ]]; then echo "oc2: --agent requires a non-empty name" >&2; return 2; fi
                shift ;;
            --db)
                if [[ $# -lt 2 ]]; then echo "oc2: --db requires a name" >&2; return 2; fi
                db="$2"; has_db=1; shift 2 ;;
            --db=*) db="${1#--db=}"; has_db=1; shift ;;
            --) direct=1; shift; args=("$@"); break ;;
            *) args+=("$1"); shift ;;
        esac
    done

    if [[ -n "$set_mod_spec" ]]; then
        oc2_wrapper_set_mod "$set_mod_spec" || return 2
        return 0
    fi
    if [[ $mono -eq 1 && $has_db -eq 1 ]]; then
        echo "oc2: --mono and --db are mutually exclusive" >&2
        return 2
    fi
    if [[ $mono -eq 1 ]]; then
        unset OPENCODE_DB
        echo "[oc2] db: monolith (V2 default naming)" >&2
    elif [[ $has_db -eq 1 ]]; then
        oc2_shard_validate_db "$db" || return 2
        export OPENCODE_DB="$db"
    else
        local sid
        if sid="$(oc2_session_arg "${args[@]}")"; then
            oc2_resolve_session_db "$sid" || oc2_shard_db
        else
            oc2_shard_db
        fi
    fi
    if [[ $persist_ctx -eq 1 && -z "$set_ctx_spec" ]]; then
        echo "oc2: --persist requires --set-ctx" >&2
        return 2
    fi
    if [[ -n "$set_ctx_spec" ]]; then
        case "${args[0]:-}" in
            debug|auth|plugin|service|models|session|serve|acp|api|mcp|stats|upgrade|uninstall|machine|pair|reload)
                echo "oc2: --set-ctx needs a session; '${args[0]}' does not open one" >&2
                return 2 ;;
        esac
        oc_context_set oc2 2 "$_OC2_NODE" "$(oc2_wrapper_config_file)" oc2_wrapper_ensure_router "$opencode" \
            "$original_pwd" "$set_ctx_spec" "$set_ctx_size" "$persist_ctx" "$run_mod" "$direct" "${args[@]}" || return 2
        args=("${OC_CTX_ARGS[@]}")
    fi
    local effort
    effort="$(oc2_wrapper_requested_effort)"

    if [[ $run_mod -eq 1 ]]; then
        oc2_wrapper_run_mod "$run_mod_force" "$opencode" "$original_pwd" "${args[@]}"
        return $?
    fi
    if [[ $direct -eq 1 ]]; then
        if [[ "${args[0]:-}" == "run" ]]; then
            oc2_wrapper_run_exec "$opencode" "$original_pwd" "$agent" "$effort" "${args[@]:1}"
        fi
        exec "$opencode" "${args[@]}"
    fi
    if [[ ${#args[@]} -eq 0 ]]; then
        oc2_wrapper_tui_exec "$opencode" "$original_pwd" "$agent" "$effort"
    fi
    case "${args[0]}" in
        debug|auth|plugin|service|models|session|serve|acp|api|mcp|stats|upgrade|uninstall|machine|pair|reload)
            exec "$opencode" "${args[@]}" ;;
    esac
    if [[ "${args[0]}" == -* ]]; then
        case "${args[0]}" in
            --help|-h|--version|-v|--standalone|--server|--server=*) exec "$opencode" "${args[@]}" ;;
        esac
        oc2_wrapper_tui_exec "$opencode" "$original_pwd" "$agent" "$effort" "${args[@]}"
    fi
    oc2_wrapper_run_exec "$opencode" "$original_pwd" "$agent" "$effort" "${args[@]}"
}
