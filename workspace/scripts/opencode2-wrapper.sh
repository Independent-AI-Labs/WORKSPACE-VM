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
    export OPENCODE_ENABLE_EXA=1
    export OPENCODE_EXPERIMENTAL_BASH_DEFAULT_TIMEOUT_MS=600000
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
    export OPENCODE_CONFIG_CONTENT='{"permissions":[{"action":"subagent","resource":"*","effect":"deny"}],"agents":{"build":{"color":"#FFFFFF"},"plan":{"color":"#A855F7"},"explore":{"disabled":true},"general":{"disabled":true}}}'
}

oc2_wrapper_resolve_target() {
    local jq_bin="$1" spec="$2" cfg="$3"
    local provider_spec model_spec
    if [[ "$spec" != */* ]]; then
        echo "oc2: --set-ctx expects <provider>/<model>, got '${spec}'" >&2
        return 2
    fi
    provider_spec="${spec%%/*}"
    model_spec="${spec#*/}"
    "$jq_bin" -r --arg ps "$provider_spec" --arg ms "$model_spec" '
        (.provider // {}) as $p
        | [ $p | to_entries[] | select(.key == $ps or .value.name == $ps) ] as $pm
        | if ($pm | length) == 0 then
            "ERR\tNo provider matches \($ps). Known providers: " + ([ $p | keys[] ] | join(", "))
          elif ($pm | length) > 1 then
            "ERR\tProvider \($ps) is ambiguous: " + ([ $pm[].key ] | join(", "))
          else
            $pm[0].key as $pid
            | [ ($pm[0].value.models // {}) | to_entries[] | select(.key == $ms or .value.name == $ms) ] as $mm
            | if ($mm | length) == 0 then
                "ERR\tNo model matches \($ms) in \($pid). Known models: " + ([ ($pm[0].value.models // {}) | keys[] ] | join(", "))
              elif ($mm | length) > 1 then
                "ERR\tModel \($ms) is ambiguous in \($pid): " + ([ $mm[].key ] | join(", "))
              else
                "OK\t\($pid)\t\($mm[0].key)"
              end
          end
    ' "$cfg"
}

oc2_wrapper_persist_ctx() {
    local jq_bin="$1" cfg="$2" provider_id="$3" model_slug="$4" size="$5"
    local tmp
    tmp="$(mktemp "${cfg}.XXXXXX")"
    if ! "$jq_bin" --arg p "$provider_id" --arg m "$model_slug" --argjson n "$size" \
        '.provider[$p].models[$m].limit.context = $n' "$cfg" > "$tmp"; then
        rm -f "$tmp"
        echo "oc2: --set-ctx could not update ${cfg}" >&2
        return 2
    fi
    cp -p "$cfg" "${cfg}.bak"
    mv "$tmp" "$cfg"
}

oc2_wrapper_set_ctx() {
    local spec="$1" size="$2" persist="$3"
    local jq_bin cfg resolved status provider_id model_slug output override base contents
    if [[ ! "$size" =~ ^[1-9][0-9]*$ ]]; then
        echo "oc2: --set-ctx size must be a positive integer, got '${size}'" >&2
        return 2
    fi
    if ! jq_bin="$(command -v jq)"; then
        echo "oc2: --set-ctx requires jq" >&2
        return 2
    fi
    cfg="$(oc2_wrapper_config_file)"
    if [[ ! -f "$cfg" ]]; then
        echo "oc2: --set-ctx: config file not found at ${cfg}" >&2
        return 2
    fi
    if ! resolved="$(oc2_wrapper_resolve_target "$jq_bin" "$spec" "$cfg")"; then
        return 2
    fi
    IFS=$'\t' read -r status provider_id model_slug <<< "$resolved"
    if [[ "$status" != "OK" ]]; then
        echo "oc2: ${provider_id}" >&2
        return 2
    fi
    output="$("$jq_bin" -r --arg p "$provider_id" --arg m "$model_slug" \
        '.provider[$p].models[$m].limit.output // empty' "$cfg")"
    if [[ -z "$output" ]]; then
        echo "oc2: --set-ctx: ${provider_id}/${model_slug} has no limit.output in ${cfg}; cannot build a valid limit override" >&2
        return 2
    fi
    override="$("$jq_bin" -cn --arg p "$provider_id" --arg m "$model_slug" --argjson n "$size" --argjson o "$output" \
        '{provider:{($p):{models:{($m):{limit:{context:$n,output:$o}}}}}}')"
    base="${OPENCODE_CONFIG_CONTENT:-}"
    if [[ -z "$base" ]]; then
        base='{}'
    fi
    contents="$("$jq_bin" -cn --argjson a "$base" --argjson b "$override" '$a * $b')"
    export OPENCODE_CONFIG_CONTENT="$contents"
    if [[ "$persist" == "1" ]]; then
        oc2_wrapper_persist_ctx "$jq_bin" "$cfg" "$provider_id" "$model_slug" "$size" || return 2
        printf '[oc2] ctx: %s/%s context=%s (persisted to %s)\n' "$provider_id" "$model_slug" "$size" "$cfg" >&2
    else
        printf '[oc2] ctx: %s/%s context=%s (this run)\n' "$provider_id" "$model_slug" "$size" >&2
    fi
}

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
        oc2_wrapper_set_ctx "$set_ctx_spec" "$set_ctx_size" "$persist_ctx" || return 2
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
