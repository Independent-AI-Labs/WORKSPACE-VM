#!/bin/bash
set -euo pipefail

usage() {
    cat <<'EOF'
Usage: rotate-oc2-shard.sh [--repo-root PATH] [--backup-dir PATH] [--db NAME]

Back up the OpenCode 2.x SQLite shard for a git repository, verify the copy,
then replace the shard with a fresh empty database.
EOF
}

repo_root=""
backup_dir="/mnt/ws-backup"
oc2_home="${OC2_HOME:-${HOME}/.opencode2}"
db_name=""

while [[ $# -gt 0 ]]; do
    case "$1" in
        --repo-root)
            [[ $# -ge 2 ]] || { echo "ERROR: --repo-root requires a path" >&2; exit 2; }
            repo_root="$2"
            shift 2
            ;;
        --backup-dir)
            [[ $# -ge 2 ]] || { echo "ERROR: --backup-dir requires a path" >&2; exit 2; }
            backup_dir="$2"
            shift 2
            ;;
        --db)
            [[ $# -ge 2 ]] || { echo "ERROR: --db requires a name" >&2; exit 2; }
            db_name="$2"
            shift 2
            ;;
        -h|--help)
            usage
            exit 0
            ;;
        *)
            echo "ERROR: unknown argument: $1" >&2
            usage >&2
            exit 2
            ;;
    esac
done

for tool in sqlite3 fuser sha256sum; do
    if [[ -z "$(command -v "$tool")" ]]; then
        echo "ERROR: required tool not found: $tool" >&2
        exit 1
    fi
done

data_dir="${oc2_home}/data/opencode"
if [[ -z "$db_name" ]]; then
    if [[ -z "$repo_root" ]]; then
        if ! repo_root="$(git rev-parse --show-toplevel 2>&1)"; then
            echo "ERROR: could not resolve git root: $repo_root" >&2
            exit 1
        fi
    elif ! repo_root="$(git -C "$repo_root" rev-parse --show-toplevel 2>&1)"; then
        echo "ERROR: not a git repository: $repo_root" >&2
        exit 1
    fi
    repo_root="$(realpath "$repo_root")"
    hash="$(printf '%s' "$repo_root" | sha256sum | cut -c1-16)"
    db_name="shard-${hash}.db"
fi

source_db="${data_dir}/${db_name}"
if [[ "$db_name" == /* ]]; then
    source_db="$db_name"
fi
if [[ "$(realpath -m "$source_db")" != "$(realpath -m "$data_dir")"/* ]]; then
    echo "ERROR: shard resolves outside OC2 data root: $source_db" >&2
    exit 1
fi
if [[ ! -f "$source_db" ]]; then
    echo "ERROR: shard not found: $source_db" >&2
    exit 1
fi
if fuser -s "$source_db"; then
    echo "ERROR: shard is in use; close opencode2 before rotating: $source_db" >&2
    exit 1
fi

repo_name="repository"
if [[ -n "$repo_root" ]]; then
    repo_name="$(basename "$repo_root")"
fi
stamp="$(date -u +%Y%m%dT%H%M%SZ)"
dest_dir="${backup_dir}/opencode2-shards/${repo_name}"
mkdir -p "$dest_dir"
dest_db="${dest_dir}/${db_name%.db}-${stamp}.db"
if [[ -e "$dest_db" ]]; then
    dest_db="${dest_dir}/${db_name%.db}-${stamp}-$$.db"
fi
if [[ -e "$dest_db" ]]; then
    echo "ERROR: backup destination already exists: $dest_db" >&2
    exit 1
fi

tmp_db="$(mktemp "${dest_db}.tmp.XXXXXX")"
cleanup() {
    rm -f "$tmp_db"
}
trap cleanup EXIT

if ! (
    cd "$dest_dir"
    sqlite3 "$source_db" ".timeout 10000" ".backup '$(basename "$tmp_db")'"
); then
    echo "ERROR: failed to back up shard to $dest_db" >&2
    exit 1
fi

check="$(sqlite3 "$tmp_db" 'PRAGMA integrity_check;')"
if [[ "$check" != "ok" ]]; then
    echo "ERROR: backup integrity check failed for $dest_db" >&2
    printf '%s\n' "$check" >&2
    exit 1
fi

mv "$tmp_db" "$dest_db"
trap - EXIT
chmod 600 "$dest_db"

rm -f "$source_db" "${source_db}-wal" "${source_db}-shm" "${source_db}-journal"
if ! sqlite3 "$source_db" 'PRAGMA user_version = 0;'; then
    echo "ERROR: backup kept at $dest_db but fresh shard creation failed: $source_db" >&2
    exit 1
fi
chmod 600 "$source_db"

printf '[rotate-oc2-shard] backup: %s\n' "$dest_db" >&2
printf '[rotate-oc2-shard] new shard: %s\n' "$source_db" >&2
