#!/bin/bash
set -euo pipefail

oc2_shard_validate_db() {
    local db="$1"
    local resolved
    resolved="$(realpath -m "$db")"
    case "$db" in
        /*) ;;
        *) resolved="$(realpath -m "${OC2_DATA_ROOT}/${db}")" ;;
    esac
    if [[ "$resolved" != "$(realpath -m "$OC2_DATA_ROOT")"/* ]]; then
        echo "oc2: --db must resolve inside the OC2 data root: $OC2_DATA_ROOT" >&2
        return 2
    fi
    if [[ "$resolved" == "$(realpath -m "${HOME}/.local/share/opencode")"/* ]]; then
        echo "oc2: --db resolves under the V1 data root" >&2
        return 2
    fi
    return 0
}

oc2_session_arg() {
    local arg
    for arg in "$@"; do
        if [[ "$arg" =~ ^ses_[A-Za-z0-9]+$ ]]; then
            printf '%s\n' "$arg"
            return 0
        fi
    done
    return 1
}

oc2_wrapper_project_id() {
    local root="$1" url rest host path norm
    if url="$(git -C "$root" remote get-url origin 2>&1)"; then
        url="${url%$'\n'}"
        url="${url%$'\r'}"
        case "$url" in
            file:*) ;;
            *://*)
                rest="${url#*://}"
                rest="${rest#*@}"
                host="${rest%%/*}"
                host="${host%%:*}"
                path="${rest#*/}"
                ;;
            *:*)
                rest="${url#*@}"
                host="${rest%%:*}"
                path="${rest#*:}"
                ;;
        esac
        if [[ -n "${host:-}" && -n "${path:-}" ]]; then
            norm="$path"
            while [[ "$norm" == /* ]]; do norm="${norm#/}"; done
            case "$norm" in
                *.git/) norm="${norm%.git/}" ;;
                *.git) norm="${norm%.git}" ;;
            esac
            while [[ "$norm" == */ ]]; do norm="${norm%/}"; done
            if [[ -n "$norm" ]]; then
                printf '%s' "git-remote:${host,,}/${norm}" | sha1sum | cut -c1-40
                return 0
            fi
        fi
    fi
    if norm="$(git -C "$root" rev-list --max-parents=0 HEAD 2>&1)" && [[ -n "$norm" ]]; then
        printf '%s\n' "${norm%%$'\n'*}"
        return 0
    fi
    return 1
}

oc2_wrapper_reconcile_shard() {
    local root="$1" canonical data_dir db sql_dir count
    if [[ -z "$(command -v sqlite3)" ]]; then
        return 0
    fi
    if ! canonical="$(oc2_wrapper_project_id "$root")"; then
        return 0
    fi
    sql_dir="${_OC2_WRAPPER_DIR}/../sql"
    data_dir="$OC2_DATA_ROOT"
    db="${data_dir}/${OPENCODE_DB}"
    [[ -f "$db" ]] || return 0
    if ! count="$(sqlite3 "file:${db}?mode=ro" < "${sql_dir}/oc2_project_table_count.sql")"; then
        return 0
    fi
    [[ "$count" == "1" ]] || return 0
    if ! count="$({
        printf ".parameter set :root '%s'\n" "${root//\'/\'\'}"
        printf ".parameter set :canon '%s'\n" "${canonical//\'/\'\'}"
        cat -- "${sql_dir}/oc2_project_sibling_count.sql"
    } | sqlite3 "file:${db}?mode=ro")"; then
        return 0
    fi
    if [[ ! "$count" =~ ^[0-9]+$ ]] || [[ "$count" -eq 0 ]]; then
        return 0
    fi
    if {
        printf ".parameter set :root '%s'\n" "${root//\'/\'\'}"
        printf ".parameter set :canon '%s'\n" "${canonical//\'/\'\'}"
        cat -- "${sql_dir}/oc2_project_reconcile.sql"
    } | sqlite3 -cmd ".timeout 3000" "$db"; then
        printf '[oc2] reconciled %s: project ids unified to %s\n' "$OPENCODE_DB" "$canonical" >&2
    else
        printf '[oc2] warning: could not reconcile project ids in %s\n' "$OPENCODE_DB" >&2
    fi
}

oc2_shard_db() {
    if [[ -n "${OPENCODE_DB:-}" ]]; then
        return 0
    fi
    local root hash
    if root="$(git rev-parse --show-toplevel 2>&1)"; then
        root="$(realpath "$root")"
        hash="$(printf '%s' "$root" | sha256sum | cut -c1-16)"
        export OPENCODE_DB="shard-${hash}.db"
        mkdir -p "$OC2_DATA_ROOT"
        local map="${OC2_DATA_ROOT}/shards.tsv"
        touch "$map"
        chmod 600 "$map"
        if ! grep -qF "${hash}"$'\t' "$map"; then
            printf '%s\t%s\n' "$hash" "$root" >> "$map"
        fi
        printf '[oc2] db shard: %s (%s)\n' "$OPENCODE_DB" "$root" >&2
        oc2_wrapper_reconcile_shard "$root"
    else
        printf '[oc2] warning: could not resolve the git root for shard selection\n' >&2
        printf '[oc2]   git said: %s\n' "$root" >&2
        printf '[oc2]   V2 will use the default database.\n' >&2
    fi
}

oc2_resolve_session_db() {
    local sid="$1" data_dir f count n
    if [[ -z "$(command -v sqlite3)" ]]; then
        return 1
    fi
    data_dir="$OC2_DATA_ROOT"
    local matches=()
    for f in "$data_dir"/*.db; do
        [[ -f "$f" ]] || continue
        if ! count="$(sqlite3 "file:${f}?mode=ro" < "${_OC2_WRAPPER_DIR}/../sql/oc2_session_table_count.sql")"; then
            continue
        fi
        [[ "$count" == "1" ]] || continue
        n="$({
            printf ".parameter set :sid '%s'\n" "${sid//\'/\'\'}"
            cat -- "${_OC2_WRAPPER_DIR}/../sql/oc2_session_exists.sql"
        } | sqlite3 "file:${f}?mode=ro")"
        if [[ "$n" == "1" ]]; then
            matches+=("$f")
        fi
    done
    if [[ ${#matches[@]} -eq 0 ]]; then
        return 1
    fi
    if [[ ${#matches[@]} -gt 1 ]]; then
        echo "oc2: session ${sid} exists in multiple OC2 databases: ${matches[*]}" >&2
        return 1
    fi
    export OPENCODE_DB="$(basename "${matches[0]}")"
    printf '[oc2] db: session owner %s (cross-db resume)\n' "$OPENCODE_DB" >&2
    return 0
}
