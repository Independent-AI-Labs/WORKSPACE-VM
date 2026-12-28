#!/bin/bash

oc_wrapper_set_mod() {
    local spec="$1"
    local cli="${_OC_WRAPPER_DIR}/../moderator/dist/cli.js"
    if [[ ! -f "$cli" ]]; then
        echo "oc: moderator CLI is missing; run make install-moderator" >&2
        return 2
    fi
    node "$cli" models set "$spec"
}

oc_wrapper_run_mod() {
    local sid="$1" force="$2" opencode="$3" original_pwd="$4"
    local -a request=(--session "$sid" --directory "$original_pwd")
    if [[ "$force" == 1 ]]; then
        request+=(--force)
        printf '[oc] run-mod-force: judging the last response for %s\n' "$sid" >&2
    else
        printf '[oc] run-mod: replaying the last moderation decision for %s\n' "$sid" >&2
    fi
    local router_url
    router_url="$(oc_wrapper_ensure_router "$opencode")" || return 1
    node "${_OC_WRAPPER_DIR}/oc-session-router.mjs" run-mod --url "$router_url" "${request[@]}" || return 1
    exec "$opencode" attach "$router_url" --dir "$original_pwd" --session "$sid"
}

oc_wrapper_finish_run_mod() {
    local force="$1" opencode="$2" original_pwd="$3" resume_sid="$4"
    shift 4
    local run_mod_sid="" _run_mod_arg
    for _run_mod_arg in "$@"; do
        if [[ "$_run_mod_arg" =~ ^ses_[A-Za-z0-9]+$ ]]; then
            run_mod_sid="$_run_mod_arg"
        elif [[ "$_run_mod_arg" != -* ]]; then
            echo "oc: --run-mod does not take a task argument: ${_run_mod_arg}" >&2
            return 2
        fi
    done
    if [[ -n "$run_mod_sid" ]]; then
        oc_wrapper_run_mod "$run_mod_sid" "$force" "$opencode" "$original_pwd"
        return $?
    fi
    if [[ -z "$resume_sid" ]]; then
        resume_sid="$(oc_wrapper_latest_session)"
    fi
    if [[ -z "$resume_sid" ]]; then
        echo "oc: --run-mod requires a session id" >&2
        return 2
    fi
    oc_wrapper_run_mod "$resume_sid" "$force" "$opencode" "$original_pwd"
}
