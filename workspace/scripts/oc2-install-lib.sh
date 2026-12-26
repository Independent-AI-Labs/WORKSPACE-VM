#!/bin/bash
set -euo pipefail

oc2_install_root() {
    local root="$PWD"
    while [[ "$root" != "/" && ! -f "$root/pyproject.toml" ]]; do
        root="$(dirname "$root")"
    done
    if [[ ! -f "$root/pyproject.toml" ]]; then
        echo "oc2-install: cannot locate workspace root from $PWD" >&2
        return 1
    fi
    printf '%s\n' "$root"
}

oc2_install_home() {
    printf '%s\n' "${OC2_HOME:-${HOME}/.opencode2}"
}

oc2_install_require_tools() {
    local tool
    for tool in npm node jq cmp cksum; do
        if ! command -v "$tool" > "${TMPDIR:-/tmp}/oc2-install-check.$$"; then
            echo "oc2-install: required tool missing: $tool" >&2
            return 1
        fi
    done
    rm -f "${TMPDIR:-/tmp}/oc2-install-check.$$"
}

oc2_install_build() {
    local package_dir="$1"
    local output
    if ! output="$(cd "$package_dir" && npm install --ignore-scripts)"; then
        printf '%s\n' "$output" >&2
        echo "oc2-install: dependency install failed in $package_dir" >&2
        return 1
    fi
    if ! output="$(cd "$package_dir" && npm run build)"; then
        printf '%s\n' "$output" >&2
        echo "oc2-install: build failed in $package_dir" >&2
        return 1
    fi
}

oc2_install_validate_release() {
    local name="$1" release="$2"
    [[ -f "${release}/package.json" ]] || { echo "oc2-install: missing package.json in release" >&2; return 1; }
    [[ -f "${release}/dist/index.js" ]] || { echo "oc2-install: missing dist/index.js in release" >&2; return 1; }
    [[ -f "${release}/index.js" ]] || { echo "oc2-install: missing index.js in release" >&2; return 1; }
    local expected="workspace-oc2-${name}"
    local actual
    actual="$(jq -r '.name' "${release}/package.json")"
    [[ "$actual" == "$expected" ]] || { echo "oc2-install: package name mismatch: $actual != $expected" >&2; return 1; }
}

oc2_install_register_config() {
    local config_root="$1" config_file="$2" entry_path="$3"
    mkdir -p "$config_root"
    if [[ ! -f "$config_file" ]]; then
        printf '{"plugins":[]}\n' > "$config_file"
    fi
    local tmp="${config_file}.$$.tmp"
    jq --arg entry "$entry_path" '
      .plugins = ((.plugins // []) | map(select((type != "object") or ((.package // "") != $entry))) + [{"package": $entry, "options": {}}])
    ' "$config_file" > "$tmp"
    cp -p "$config_file" "${config_file}.bak"
    mv "$tmp" "$config_file"
    chmod 600 "$config_file"
}

oc2_install_component() {
    local name="$1" package_dir="$2" plugin_id="$3"
    local workspace root home state_dir releases current plugin_dir link config_root config_file
    workspace="$(oc2_install_root)"
    home="$(oc2_install_home)"
    state_dir="${home}/state/plugins/${name}"
    releases="${state_dir}/releases"
    current="${state_dir}/current"
    plugin_dir="${home}/config/opencode/plugins"
    link="${plugin_dir}/${name}"
    config_root="${home}/config/opencode"
    config_file="${config_root}/opencode.jsonc"
    if [[ ! -f "$config_file" && -f "${config_root}/opencode.json" ]]; then
        config_file="${config_root}/opencode.json"
    fi
    if [[ -z "${OC2_SKIP_BUILD:-}" ]]; then
        oc2_install_build "${package_dir}"
    fi
    oc2_install_validate_release "$name" "${package_dir}"
    mkdir -p "$releases" "$plugin_dir" "$home/state/opencode"
    local stage release_id release
    stage="$(mktemp -d "${releases}/.stage-XXXXXX")"
    trap 'rm -rf "$stage"' EXIT
    cp -R "${package_dir}/dist" "${stage}/dist"
    cp "${package_dir}/package.json" "${stage}/package.json"
    printf 'export { default } from "./dist/index.js"\n' > "${stage}/index.js"
    release_id="$(cksum "${stage}/package.json" "${stage}/index.js" "${stage}/dist"/*.js | cksum | cut -d ' ' -f 1)"
    release="${releases}/${release_id}"
    if [[ ! -d "$release" ]]; then
        mv "$stage" "$release"
    else
        rm -rf "$stage"
    fi
    trap - EXIT
    oc2_install_validate_release "$name" "$release"
    ln -sfn "releases/${release_id}" "${state_dir}/.current-${release_id}"
    mv -Tf "${state_dir}/.current-${release_id}" "$current"
    ln -sfn "${current}" "$link"
    oc2_install_register_config "$config_root" "$config_file" "file://${link}"
    printf 'installed oc2 %s release: %s\n' "$name" "$release"
}

oc2_install_verify_component() {
    local name="$1"
    local home state_dir current link release config_root config_file actual
    home="$(oc2_install_home)"
    state_dir="${home}/state/plugins/${name}"
    current="${state_dir}/current"
    link="${home}/config/opencode/plugins/${name}"
    config_root="${home}/config/opencode"
    config_file="${config_root}/opencode.jsonc"
    if [[ ! -f "$config_file" && -f "${config_root}/opencode.json" ]]; then
        config_file="${config_root}/opencode.json"
    fi
    [[ -L "$current" ]] || { echo "verify: no active release for $name" >&2; return 1; }
    release="$(readlink -f "$current")"
    [[ -d "$release" && "$release" == "${state_dir}/releases"/* ]] || { echo "verify: invalid release target: $release" >&2; return 1; }
    [[ -L "$link" ]] || { echo "verify: missing plugin link: $link" >&2; return 1; }
    actual="$(readlink -f "$link")"
    [[ "$actual" == "$release" ]] || { echo "verify: plugin link mismatch: $actual != $release" >&2; return 1; }
    oc2_install_validate_release "$name" "$release"
    jq -e --arg entry "file://${link}" '.plugins | any(.package == $entry)' "$config_file" > "${TMPDIR:-/tmp}/oc2-verify.$$"
    rm -f "${TMPDIR:-/tmp}/oc2-verify.$$"
    printf 'verified oc2 %s release: %s\n' "$name" "$release"
}

oc2_install_status_component() {
    local name="$1"
    local home state_dir current link release
    home="$(oc2_install_home)"
    state_dir="${home}/state/plugins/${name}"
    current="${state_dir}/current"
    link="${home}/config/opencode/plugins/${name}"
    if [[ ! -L "$current" ]]; then
        printf 'active release: none\n'
        return 0
    fi
    release="$(readlink -f "$current")"
    printf 'active release: %s\n' "$release"
    printf 'entry: %s\n' "$link"
}

oc2_install_uninstall_component() {
    local name="$1"
    local home state_dir link config_root config_file tmp
    home="$(oc2_install_home)"
    state_dir="${home}/state/plugins/${name}"
    link="${home}/config/opencode/plugins/${name}"
    config_root="${home}/config/opencode"
    config_file="${config_root}/opencode.jsonc"
    if [[ ! -f "$config_file" && -f "${config_root}/opencode.json" ]]; then
        config_file="${config_root}/opencode.json"
    fi
    if [[ -L "$link" ]]; then
        local expected actual
        expected="$(readlink -f "$link")"
        if [[ "$expected" == "${state_dir}"/* ]]; then
            rm -f "$link"
        else
            echo "uninstall: refusing to remove non-oc2 link: $link" >&2
            return 1
        fi
    fi
    if [[ -f "$config_file" ]]; then
        tmp="${config_file}.$$.tmp"
        jq --arg entry "file://${link}" '.plugins = ((.plugins // []) | map(select((type != "object") or ((.package // "") != $entry))))' "$config_file" > "$tmp"
        mv "$tmp" "$config_file"
        chmod 600 "$config_file"
    fi
    rm -rf "$state_dir"
    printf 'uninstalled oc2 %s\n' "$name"
}
