#!/bin/bash
set -euo pipefail

oc2_wrapper_set_mod() {
    local spec="$1"
    local cli="${_OC2_WRAPPER_DIR}/../opencode2/moderator/dist/cli.js"
    if [[ ! -f "$cli" ]]; then
        echo "oc2: moderator CLI is missing; run make install-oc2-moderator" >&2
        return 2
    fi
    "$_OC2_NODE" "$cli" models set "$spec"
}

oc2_wrapper_run_mod() {
    local force="$1" opencode="$2" original_pwd="$3"
    shift 3
    local sid="" arg
    for arg in "$@"; do
        if [[ "$arg" =~ ^ses_[A-Za-z0-9]+$ ]]; then
            sid="$arg"
        elif [[ "$arg" != -* ]]; then
            echo "oc2: --run-mod does not take a task argument: ${arg}" >&2
            return 2
        fi
    done
    if [[ -z "$sid" ]]; then
        if [[ -z "$(command -v sqlite3)" ]]; then
            echo "oc2: --run-mod requires sqlite3 to resolve the latest session" >&2
            return 2
        fi
        local db_path="${OC2_DATA_ROOT}/${OPENCODE_DB:-opencode.db}"
        sid="$(sqlite3 "file:${db_path}?mode=ro" < "${_OC2_WRAPPER_DIR}/../sql/oc2_latest_session.sql")"
    fi
    if [[ -z "$sid" ]]; then
        echo "oc2: --run-mod requires a session id" >&2
        return 2
    fi
    local cli="${_OC2_WRAPPER_DIR}/../opencode2/moderator/dist/cli.js" action="replay"
    if [[ ! -f "$cli" ]]; then
        echo "oc2: moderator CLI is missing; run make install-oc2-moderator" >&2
        return 2
    fi
    if [[ "$force" == "1" ]]; then
        action="judge"
        printf '[oc2] run-mod-force: judging the last response for %s\n' "$sid" >&2
    else
        printf '[oc2] run-mod: replaying the last moderation decision for %s\n' "$sid" >&2
    fi
    local router_url
    router_url="$(oc2_wrapper_ensure_router "$opencode")"
    "$_OC2_NODE" "$cli" "$action" "$router_url" "${OPENCODE_DB:-opencode.db}" "$sid" >&2 || return 1
    exec "$opencode" --server "$router_url" --session "$sid"
}
