#!/bin/bash
# The --set-ctx option of the oc and oc2 wrappers. It changes one session only: the one the
# arguments resume, or a new one that is created before OpenCode opens it.
set -euo pipefail

_OC_CONTEXT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# Resolve "<provider>/<model>" to "OK\t<providerID>\t<modelSlug>", matching the
# provider/model keys first and their configured names second. Prints an ERR
# line with a candidate list when the spec is unknown or ambiguous.
oc_context_resolve_target() {
    local name="$1" jq_bin="$2" spec="$3" cfg="$4"
    if [[ "$spec" != */* ]]; then
        echo "${name}: --set-ctx expects <provider>/<model>, got '${spec}'" >&2
        return 2
    fi
    "$jq_bin" -r --arg ps "${spec%%/*}" --arg ms "${spec#*/}" '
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

# Write limit.context into the config file in place, keeping a .bak copy.
oc_context_persist() {
    local name="$1" jq_bin="$2" cfg="$3" provider_id="$4" model_slug="$5" size="$6"
    local tmp
    tmp="$(mktemp "${cfg}.XXXXXX")"
    if ! "$jq_bin" --arg p "$provider_id" --arg m "$model_slug" --argjson n "$size" \
        '.provider[$p].models[$m].limit.context = $n' "$cfg" > "$tmp"; then
        rm -f "$tmp"
        echo "${name}: --set-ctx could not update ${cfg}" >&2
        return 2
    fi
    cp -p "$cfg" "${cfg}.bak"
    mv "$tmp" "$cfg"
}

# Validate the option values. Sets OC_CTX_PROVIDER, OC_CTX_MODEL and OC_CTX_OUTPUT.
oc_context_check() {
    local name="$1" jq_bin="$2" spec="$3" size="$4" cfg="$5"
    local resolved status
    if [[ ! "$size" =~ ^[1-9][0-9]*$ ]]; then
        echo "${name}: --set-ctx size must be a positive integer, got '${size}'" >&2
        return 2
    fi
    if [[ ! -f "$cfg" ]]; then
        echo "${name}: --set-ctx: config file not found at ${cfg}" >&2
        return 2
    fi
    resolved="$(oc_context_resolve_target "$name" "$jq_bin" "$spec" "$cfg")" || return 2
    IFS=$'\t' read -r status OC_CTX_PROVIDER OC_CTX_MODEL <<< "$resolved"
    if [[ "$status" != "OK" ]]; then
        echo "${name}: ${OC_CTX_PROVIDER}" >&2
        return 2
    fi
    OC_CTX_OUTPUT="$("$jq_bin" -r --arg p "$OC_CTX_PROVIDER" --arg m "$OC_CTX_MODEL" \
        '.provider[$p].models[$m].limit.output // empty' "$cfg")"
    if [[ -z "$OC_CTX_OUTPUT" ]]; then
        echo "${name}: --set-ctx: ${OC_CTX_PROVIDER}/${OC_CTX_MODEL} has no limit.output in ${cfg}; cannot build a valid limit override" >&2
        return 2
    fi
}

# Split the arguments into OC_CTX_REQUEST (options for oc-set-context.mjs) and OC_CTX_REST.
oc_context_split_args() {
    local name="$1" original_pwd="$2" run_mod="$3" has_session=0 interactive=0 run=0
    shift 3
    OC_CTX_REQUEST=() OC_CTX_REST=()
    local directory="$original_pwd"
    if [[ $# -gt 0 && "$1" != -* && "$run_mod" == 0 ]]; then run=1; fi
    while [[ $# -gt 0 ]]; do
        case "$1" in
            --fork|--worktree|--worktree=*|-w|--archived|--attach|--attach=*|--server|--server=*|--standalone|--help|-h|--version|-V|-v)
                echo "${name}: --set-ctx cannot be combined with $1" >&2
                return 2 ;;
            -s|--session|--title|--dir)
                if [[ $# -lt 2 ]]; then echo "${name}: $1 requires a value" >&2; return 2; fi
                case "$1" in
                    --title) OC_CTX_REQUEST+=(--title "$2"); OC_CTX_REST+=("$1" "$2") ;;
                    --dir) directory="$2"; OC_CTX_REST+=("$1" "$2") ;;
                    *) OC_CTX_REQUEST+=(--session "$2"); has_session=1 ;;
                esac
                shift 2; continue ;;
            --session=*) OC_CTX_REQUEST+=(--session "${1#--session=}"); has_session=1 ;;
            -c|--continue) OC_CTX_REQUEST+=(--continue); has_session=1 ;;
            --) OC_CTX_REST+=("$@"); break ;;
            -i|--interactive) interactive=1; OC_CTX_REST+=("$1") ;;
            *)
                if [[ "$run_mod" == 1 && "$1" =~ ^ses_[A-Za-z0-9]+$ ]]; then
                    OC_CTX_REQUEST+=(--session "$1"); has_session=1
                else
                    OC_CTX_REST+=("$1")
                fi ;;
        esac
        shift
    done
    if [[ "$run_mod" == 1 && $has_session -eq 0 ]]; then
        echo "${name}: --set-ctx with --run-mod requires a session id" >&2
        return 2
    fi
    if [[ $run -eq 1 && $interactive -eq 0 ]]; then OC_CTX_REQUEST+=(--run); fi
    OC_CTX_REQUEST+=(--directory "$directory")
}

# Ask the router to change the session. Sets OC_CTX_ARGS to the arguments that open it.
oc_context_apply() {
    local name="$1" major="$2" node_bin="$3" router_url="$4" size="$5"
    local sid
    sid="$("$node_bin" "${_OC_CONTEXT_DIR}/oc-set-context.mjs" --major "$major" --url "$router_url" \
        --provider "$OC_CTX_PROVIDER" --model "$OC_CTX_MODEL" --context "$size" --output "$OC_CTX_OUTPUT" \
        "${OC_CTX_REQUEST[@]}")" || return 2
    if [[ "${OC_CTX_REST[0]:-}" == "run" ]]; then
        OC_CTX_ARGS=(run --session "$sid" "${OC_CTX_REST[@]:1}")
    else
        OC_CTX_ARGS=("${OC_CTX_REST[@]}" --session "$sid")
    fi
    printf '[%s] ctx: %s/%s context=%s (session %s)\n' "$name" "$OC_CTX_PROVIDER" "$OC_CTX_MODEL" "$size" "$sid" >&2
}

# Usage: oc_context_set <name> <major> <node> <config> <ensure-router function> <opencode>
#                       <pwd> <spec> <size> <persist> <run-mod> <direct> [arguments...]
oc_context_set() {
    local name="$1" major="$2" node_bin="$3" cfg="$4" ensure_router="$5" opencode="$6"
    local original_pwd="$7" spec="$8" size="$9" persist="${10}" run_mod="${11}" direct="${12}"
    local jq_bin router_url
    shift 12
    if ! jq_bin="$(command -v jq)"; then
        echo "${name}: --set-ctx requires jq" >&2
        return 2
    fi
    oc_context_check "$name" "$jq_bin" "$spec" "$size" "$cfg" || return 2
    if [[ "$direct" == 1 && "${1:-}" != "run" ]]; then
        echo "${name}: --set-ctx needs a session; '${1:-}' does not open one" >&2
        return 2
    fi
    oc_context_split_args "$name" "$original_pwd" "$run_mod" "$@" || return 2
    router_url="$("$ensure_router" "$opencode")" || return 2
    oc_context_apply "$name" "$major" "$node_bin" "$router_url" "$size" || return 2
    if [[ "$persist" == 1 ]]; then
        oc_context_persist "$name" "$jq_bin" "$cfg" "$OC_CTX_PROVIDER" "$OC_CTX_MODEL" "$size" || return 2
        printf '[%s] ctx: saved as the default for new servers in %s\n' "$name" "$cfg" >&2
    fi
}
