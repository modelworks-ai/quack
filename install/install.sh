#!/usr/bin/env bash
#
# xrouter installer — bash bootstrap phase.
#
# This script does the minimum needed to get Node running, then hands off
# to the Node installer (dist/install.js inside the release tarball) which
# handles the actual install with spinners, progress, and PATH config.
#
# Tarballs are downloaded from GitHub Releases (never the npm registry) and
# verified against the published SHA256 before extraction.
#
# Usage:
#   curl -fsSL https://raw.githubusercontent.com/modelworks-ai/xrouter/main/install/install.sh | bash
#
# Options:
#   -v, --version <version>   Install a specific version
#   --target <dir>            Install into <dir> instead of ~/.xrouter
#   --no-modify-path          Don't modify shell config files
#   -h, --help                Display this help message
#
# Environment:
#   NONINTERACTIVE=1          Skip confirmation prompt
#   CI=1                      Implies NONINTERACTIVE
#   XROUTER_NODE_VERSION        Override bundled Node version (default: 22.19.0)
#
set -euo pipefail

APP=xrouter
GITHUB_REPO="modelworks-ai/xrouter"
INSTALL_DIR="$HOME/.xrouter"
NODE_DIR="$INSTALL_DIR/node"

BUNDLED_NODE_VERSION="${XROUTER_NODE_VERSION:-22.19.0}"

# Terminal colors (disabled when not a TTY).
if [ -t 1 ]; then
  MUTED='\033[0;2m'
  RED='\033[0;31m'
  ORANGE='\033[38;5;214m'
  BOLD='\033[1m'
  NC='\033[0m'
else
  MUTED='' RED='' ORANGE='' BOLD='' NC=''
fi

abort() {
  printf "${RED}Error: %s${NC}\n" "$*" >&2
  exit 1
}

warn() {
  printf "${ORANGE}Warning: %s${NC}\n" "$*" >&2
}

info() {
  printf "${MUTED}%s${NC}\n" "$*" >&2
}

ohai() {
  printf "${BOLD}==> %s${NC}\n" "$*" >&2
}

shell_join() {
  local arg
  printf "%s" "$1"
  shift
  for arg in "$@"; do
    printf " %s" "${arg// /\ }"
  done
}

# Retry with exponential backoff (Homebrew pattern).
retry() {
  local tries="$1" n="$1" pause=2
  shift
  if ! "$@"; then
    while [ $((--n)) -gt 0 ]; do
      warn "Retrying in ${pause}s: $(shell_join "$@")"
      sleep "$pause"
      pause=$((pause * 2))
      if "$@"; then
        return 0
      fi
    done
    abort "Failed ${tries} times: $(shell_join "$@")"
  fi
}

# ---------------------------------------------------------------------------
# Option parsing
# ---------------------------------------------------------------------------

usage() {
  cat <<EOF
xrouter Installer

Usage:
  curl -fsSL https://raw.githubusercontent.com/modelworks-ai/xrouter/main/install/install.sh | bash

Options:
  -v, --version <version>   Install a specific version (e.g., 0.1.0)
  --target <dir>            Install into <dir> instead of ~/.xrouter
  --no-modify-path          Don't modify shell config files (.zshrc, .bashrc, etc.)
  -h, --help                Display this help message

Environment:
  NONINTERACTIVE=1          Install without prompting
  CI=1                      Implies NONINTERACTIVE
  XROUTER_NODE_VERSION        Override bundled Node version (default: ${BUNDLED_NODE_VERSION})
EOF
}

requested_version=""
target_dir=""
no_modify_path=false

while [ $# -gt 0 ]; do
  case "$1" in
    -h|--help)
      usage
      exit 0
      ;;
    -v|--version)
      [ -n "${2:-}" ] || abort "--version requires a version argument"
      requested_version="$2"
      shift 2
      ;;
    --target)
      [ -n "${2:-}" ] || abort "--target requires a directory argument"
      target_dir="$2"
      shift 2
      ;;
    --no-modify-path)
      no_modify_path=true
      shift
      ;;
    *)
      warn "Unknown option: '$1'"
      shift
      ;;
  esac
done

# ---------------------------------------------------------------------------
# Interactivity detection (Homebrew pattern)
# ---------------------------------------------------------------------------

if [ -z "${NONINTERACTIVE-}" ]; then
  if [ -n "${CI-}" ]; then
    NONINTERACTIVE=1
    warn "Running in non-interactive mode because \$CI is set."
  elif [ ! -t 0 ]; then
    NONINTERACTIVE=1
    warn "Running in non-interactive mode because stdin is not a TTY."
  fi
fi

# ---------------------------------------------------------------------------
# Dependency checks
# ---------------------------------------------------------------------------

command -v curl >/dev/null 2>&1 || abort "'curl' is required but not installed."
command -v tar >/dev/null 2>&1 || abort "'tar' is required but not installed."

# ---------------------------------------------------------------------------
# Node detection — system Node or bundled fallback
# ---------------------------------------------------------------------------

node_major_version() {
  local node_bin="$1"
  [ -x "$node_bin" ] || echo 0
  local ver
  ver="$("$node_bin" --version 2>/dev/null || echo "")"
  ver="${ver#v}"
  echo "${ver%%.*}"
}

REQUIRED_NODE_MAJOR=18
SYSTEM_NODE=""
SYSTEM_NODE_MAJOR=0
BUNDLED_NODE_FLAG=""

if command -v node >/dev/null 2>&1; then
  SYSTEM_NODE="$(command -v node)"
  SYSTEM_NODE_MAJOR="$(node_major_version "$SYSTEM_NODE")"
fi

USE_NODE=""

if [ "$SYSTEM_NODE_MAJOR" -ge "$REQUIRED_NODE_MAJOR" ]; then
  USE_NODE="$SYSTEM_NODE"
  info "Using system Node: $("$SYSTEM_NODE" --version)"
else
  if [ "$SYSTEM_NODE_MAJOR" -gt 0 ]; then
    warn "System Node is v${SYSTEM_NODE_MAJOR} (need >=${REQUIRED_NODE_MAJOR})."
  else
    info "Node not found on system."
  fi

  # Check for previously-bundled Node.
  BUNDLED_NODE_BIN="$NODE_DIR/node"
  if [ -x "$BUNDLED_NODE_BIN" ]; then
    BUNDLED_NODE_MAJOR="$(node_major_version "$BUNDLED_NODE_BIN")"
    if [ "$BUNDLED_NODE_MAJOR" -ge "$REQUIRED_NODE_MAJOR" ]; then
      USE_NODE="$BUNDLED_NODE_BIN"
      info "Using previously-bundled Node: $("$BUNDLED_NODE_BIN" --version)"
    fi
  fi

  # Download bundled Node if still needed.
  if [ -z "$USE_NODE" ]; then
    ohai "Downloading bundled Node ${BUNDLED_NODE_VERSION}..."

    raw_os="$(uname -s)"
    os="$(echo "$raw_os" | tr '[:upper:]' '[:lower:]')"
    case "$raw_os" in
      Darwin*) os="darwin" ;;
      Linux*)  os="linux" ;;
      MINGW*|MSYS*|CYGWIN*) os="windows" ;;
    esac

    arch="$(uname -m)"
    [ "$arch" = "aarch64" ] && arch="arm64"
    [ "$arch" = "x86_64" ] && arch="x64"

    # Rosetta detection on macOS x64.
    if [ "$os" = "darwin" ] && [ "$arch" = "x64" ]; then
      rosetta="$(sysctl -n sysctl.proc_translated 2>/dev/null || echo 0)"
      [ "$rosetta" = "1" ] && arch="arm64"
    fi

    case "${os}-${arch}" in
      linux-x64|linux-arm64|darwin-x64|darwin-arm64) ;;
      *)
        abort "Unsupported OS/Arch for bundled Node: ${os}/${arch}. Install Node ${REQUIRED_NODE_MAJOR}+ manually from https://nodejs.org"
        ;;
    esac

    node_filename="node-v${BUNDLED_NODE_VERSION}-${os}-${arch}.tar.xz"
    node_url="https://nodejs.org/dist/v${BUNDLED_NODE_VERSION}/${node_filename}"

    tmp_node_dir="${TMPDIR:-/tmp}/xrouter_node_$$"
    mkdir -p "$tmp_node_dir"

    if ! retry 3 curl -fsL -o "$tmp_node_dir/$node_filename" "$node_url"; then
      rm -rf "$tmp_node_dir"
      abort "Failed to download Node ${BUNDLED_NODE_VERSION}. Install Node ${REQUIRED_NODE_MAJOR}+ manually from https://nodejs.org"
    fi

    tar -xf "$tmp_node_dir/$node_filename" -C "$tmp_node_dir"
    mkdir -p "$NODE_DIR"
    cp "$tmp_node_dir/node-v${BUNDLED_NODE_VERSION}-${os}-${arch}/bin/node" "$NODE_DIR/node"
    chmod 755 "$NODE_DIR/node"
    rm -rf "$tmp_node_dir"

    USE_NODE="$NODE_DIR/node"
    BUNDLED_NODE_FLAG="--bundled-node"
    info "Bundled Node installed: $("$USE_NODE" --version)"
  fi
fi

# ---------------------------------------------------------------------------
# Version resolution (GitHub Releases — never the npm registry)
# ---------------------------------------------------------------------------

# Extract a field from the release JSON: first "browser_download_url" whose
# value ends in the given suffix, or the tag_name.
release_asset_url() {
  echo "$1" | tr ',' '\n' | sed -n "s/.*\"browser_download_url\": *\"\([^\"]*$2\)\".*/\1/p" | head -1
}

if [ -z "$requested_version" ]; then
  release_json="$(curl -fsSL "https://api.github.com/repos/${GITHUB_REPO}/releases/latest" || true)"
  specific_version="$(echo "$release_json" | sed -n 's/.*"tag_name": *"\([^"]*\)".*/\1/p' | head -1)"
  specific_version="${specific_version#v}"

  [ -n "$specific_version" ] || abort "Failed to resolve the latest release from ${GITHUB_REPO} (no releases published yet?)."
else
  specific_version="${requested_version#v}"
  release_json="$(curl -fsSL "https://api.github.com/repos/${GITHUB_REPO}/releases/tags/v${specific_version}" || true)"

  [ -n "$release_json" ] || abort "Failed to fetch release v${specific_version} from ${GITHUB_REPO}."
fi

tarball_url="$(release_asset_url "$release_json" '\.tar\.gz')"
sha256_url="$(release_asset_url "$release_json" '\.sha256')"

[ -n "$tarball_url" ] || abort "Release v${specific_version} has no .tar.gz asset."
[ -n "$sha256_url" ] || abort "Release v${specific_version} has no .sha256 asset; refusing to install unverified."

# ---------------------------------------------------------------------------
# Confirmation prompt (Homebrew pattern)
# ---------------------------------------------------------------------------

if [ -z "${NONINTERACTIVE-}" ]; then
  printf "\n"
  ohai "This script will install:"
  echo "  ${INSTALL_DIR}/bin/xrouter"
  echo "  ${INSTALL_DIR}/dist/"
  [ -n "$BUNDLED_NODE_FLAG" ] && echo "  ${NODE_DIR}/node (bundled)"
  printf "\n"
  printf "Press ${BOLD}RETURN${NC}/${BOLD}ENTER${NC} to continue or any other key to abort:\n"
  if [ -t 0 ]; then
    save_state="$(stty -g 2>/dev/null || true)"
    stty raw -echo 2>/dev/null || true
    c=""
    read -r -n 1 c || true
    [ -n "$save_state" ] && stty "$save_state" 2>/dev/null || true
    printf "\n"
    [ "$c" = "$(printf '\r')" ] || [ "$c" = "$(printf '\n')" ] || exit 1
  fi
fi

# ---------------------------------------------------------------------------
# Download with progress bar (OpenCode pattern)
# ---------------------------------------------------------------------------

print_progress() {
  local bytes="$1" length="$2"
  [ "$length" -gt 0 ] 2>/dev/null || return 0

  local width=50
  local percent=$(( bytes * 100 / length ))
  [ "$percent" -gt 100 ] && percent=100
  local on=$(( percent * width / 100 ))
  local off=$(( width - on ))

  local filled empty
  filled="$(printf "%*s" "$on" "")"
  filled="${filled// /■}"
  empty="$(printf "%*s" "$off" "")"
  empty="${empty// /･}"

  printf "\r${ORANGE}%s%s %3d%%${NC}" "$filled" "$empty" "$percent" >&4
}

download_with_progress() {
  local url="$1" output="$2"

  if [ -t 2 ]; then
    exec 4>&2
  else
    exec 4>/dev/null
  fi

  local headers="${output}.headers"
  printf "\033[?25l" >&4
  trap 'trap - RETURN; rm -f "$headers"; printf "\033[?25h" >&4; exec 4>&-' RETURN

  curl -fsL -D "$headers" -o "$output" "$url" &
  local curl_pid=$!

  local length bytes
  while kill -0 "$curl_pid" 2>/dev/null; do
    if [ -f "$output" ]; then
      length="$(grep -i '^content-length:' "$headers" 2>/dev/null | tail -n1 | tr -dc '0-9' || true)"
      bytes="$(ls -ln "$output" | awk '{print $5}')"
      print_progress "$bytes" "${length:-0}"
    fi
    sleep 0.1 2>/dev/null || sleep 1
  done

  local ret=0
  wait "$curl_pid" || ret=$?
  if [ "$ret" -eq 0 ]; then
    bytes="$(ls -ln "$output" | awk '{print $5}')"
    print_progress "$bytes" "$bytes"
  fi
  echo "" >&4
  return $ret
}

# ---------------------------------------------------------------------------
# Download & verify the release tarball
# ---------------------------------------------------------------------------

ohai "Downloading ${APP} ${specific_version}..."

tmp_dir="${TMPDIR:-/tmp}/xrouter_install_$$"
mkdir -p "$tmp_dir"
trap 'rm -rf "$tmp_dir"' EXIT

filename="xrouter-v${specific_version}.tar.gz"

if ! download_with_progress "$tarball_url" "$tmp_dir/$filename"; then
  curl -f -# -L -o "$tmp_dir/$filename" "$tarball_url"
fi

# ---------------------------------------------------------------------------
# SHA256 verification — fail closed. Never extract an unverified tarball.
# ---------------------------------------------------------------------------

curl -fsL -o "$tmp_dir/$filename.sha256" "$sha256_url" || abort "Failed to download the SHA256 checksum."

expected_sha="$(awk '{print $1}' "$tmp_dir/$filename.sha256")"
[ -n "$expected_sha" ] || abort "Checksum file is empty."

actual_sha=""
if command -v sha256sum >/dev/null 2>&1; then
  actual_sha="$(sha256sum "$tmp_dir/$filename" | awk '{print $1}')"
elif command -v shasum >/dev/null 2>&1; then
  actual_sha="$(shasum -a 256 "$tmp_dir/$filename" | awk '{print $1}')"
else
  abort "Neither sha256sum nor shasum is available; cannot verify the download."
fi

if [ "$actual_sha" != "$expected_sha" ]; then
  abort "Checksum mismatch for ${filename}.
  expected: ${expected_sha}
  actual:   ${actual_sha}
The download may be corrupted or tampered with. Aborting."
fi
info "Checksum verified: ${actual_sha}"

tar -xzf "$tmp_dir/$filename" -C "$tmp_dir"

# ---------------------------------------------------------------------------
# Hand off to the Node installer
# ---------------------------------------------------------------------------

# Build args for the Node installer.
node_installer_args="--version $specific_version"
[ -n "$target_dir" ] && node_installer_args="$node_installer_args --target $target_dir"
[ "$no_modify_path" = "true" ] && node_installer_args="$node_installer_args --no-modify-path"
[ -n "$BUNDLED_NODE_FLAG" ] && node_installer_args="$node_installer_args $BUNDLED_NODE_FLAG"

# The extracted tarball has: package/dist/install.js
exec "$USE_NODE" "$tmp_dir/package/dist/install.js" $node_installer_args
