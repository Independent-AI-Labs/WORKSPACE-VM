#!/usr/bin/env bash
set -euo pipefail

# Git LFS and Git Xet Bootstrap Script for WORKSPACE-ORCHESTRATOR
# Downloads pinned, SHA-256 verified git-lfs and git-xet binaries for
# HuggingFace large file support. Versions are pinned (no GitHub API
# lookup): the API is rate-limited and unreachable in some build
# sandboxes, and "latest" is not reproducible.

_SELF="${BASH_SOURCE[0]}"
if [ -n "${SHG_SCRIPT_PATH:-}" ]; then _SELF="$SHG_SCRIPT_PATH"; fi
SCRIPT_DIR="$(cd "$(dirname "$_SELF")" && pwd)"
PROJECT_ROOT="$(cd "$SCRIPT_DIR/../../.." && pwd)"

BOOT_DIR="${BOOT_LINUX_DIR:-${PROJECT_ROOT}/.boot-linux}"
BIN_DIR="${BOOT_DIR}/bin"

LFS_VERSION="3.7.1"
XET_VERSION="0.2.1"

# Color output
RED='\033[0;31m'
GREEN='\033[0;32m'
NC='\033[0m'

log_info() { echo -e "${GREEN}[INFO]${NC} $*"; }
log_error() { echo -e "${RED}[ERROR]${NC} $*" >&2; }

mkdir -p "${BIN_DIR}"

# Detect architecture
case "$(uname -m)" in
    x86_64*)
        LFS_ARCH="amd64"
        XET_ARCH="x86_64"
        LFS_SHA256="1c0b6ee5200ca708c5cebebb18fdeb0e1c98f1af5c1a9cba205a4c0ab5a5ec08"
        XET_SHA256="e6354d55704cc838d1feed79ee27b9b89da7752ae98bd83df5797c180700fdb1"
        ;;
    arm64*|aarch64*)
        LFS_ARCH="arm64"
        XET_ARCH="aarch64"
        LFS_SHA256="73a9c90eeb4312133a63c3eaee0c38c019ea7bfa0953d174809d25b18588dd8d"
        XET_SHA256="3ba6f6f57b5a0f934e2746dcb5ab28161ddb60269b77e805290d97e49b1b4647"
        ;;
    *) log_error "Unsupported architecture: $(uname -m)"; exit 1 ;;
esac

# download URL DEST SHA256 - fail on HTTP error or checksum mismatch.
download_verified() {
    local url="$1" dest="$2" sha="$3"
    curl -LsSf "$url" -o "$dest"
    if ! echo "${sha}  ${dest}" | sha256sum --check --status; then
        log_error "SHA-256 mismatch for $url"
        return 1
    fi
}

# ==============================================================================
# Install git-lfs
# ==============================================================================
install_git_lfs() {
    if [ -x "${BIN_DIR}/git-lfs" ]; then
        log_info "git-lfs already installed"
        "${BIN_DIR}/git-lfs" --version
        return 0
    fi

    log_info "Installing git-lfs v${LFS_VERSION}..."
    local tmp
    tmp="$(mktemp -d)"
    local url="https://github.com/git-lfs/git-lfs/releases/download/v${LFS_VERSION}/git-lfs-linux-${LFS_ARCH}-v${LFS_VERSION}.tar.gz"
    download_verified "$url" "$tmp/git-lfs.tar.gz" "$LFS_SHA256"
    tar -xzf "$tmp/git-lfs.tar.gz" -C "$tmp"
    install -m 0755 "$tmp/git-lfs-${LFS_VERSION}/git-lfs" "${BIN_DIR}/git-lfs"
    rm -rf "$tmp"

    log_info "git-lfs installed successfully"
    "${BIN_DIR}/git-lfs" --version
}

# ==============================================================================
# Install git-xet
# ==============================================================================
install_git_xet() {
    if [ -x "${BIN_DIR}/git-xet" ]; then
        log_info "git-xet already installed"
        "${BIN_DIR}/git-xet" --version
        return 0
    fi

    log_info "Installing git-xet v${XET_VERSION}..."
    local tmp
    tmp="$(mktemp -d)"
    local url="https://github.com/huggingface/xet-core/releases/download/git-xet-v${XET_VERSION}/git-xet-linux-${XET_ARCH}.zip"
    download_verified "$url" "$tmp/git-xet.zip" "$XET_SHA256"
    unzip -q "$tmp/git-xet.zip" -d "$tmp"
    install -m 0755 "$tmp/git-xet" "${BIN_DIR}/git-xet"
    rm -rf "$tmp"

    log_info "git-xet installed successfully"
    "${BIN_DIR}/git-xet" --version
}

# ==============================================================================
# Main
# ==============================================================================
install_git_lfs
install_git_xet

log_info "Git LFS and Xet tools installed to ${BIN_DIR}"
