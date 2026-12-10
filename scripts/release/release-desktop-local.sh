#!/usr/bin/env bash
# Builds Windows x64, macOS arm64 (cross-built), Web, and Android arm64 Rune
# desktop canary artifacts from a clean checkout of origin/develop, signs them
# locally with vaulted keys, and publishes them via scripts/release/publish-desktop-rune.sh.
#
# Usage:
#   scripts/release/release-desktop-local.sh [--dry-run] [--force] [--ref <git-ref>]
#
# Env overrides:
#   DRY_RUN=1                 Build, package, and test signing without publishing to GitHub
#   FORCE=1                   Build even if the commit is already live or watched paths didn't change
#   RELEASE_REF               Git ref to build (default: origin/develop)
#   REPO_URL                  Git remote URL (default: git@github.com:QuillDev/nako.git)
#   GH_REPO                   GitHub repo (default: QuillDev/nako)
#   RELEASE_TAG               GitHub release tag (default: desktop-rune-canary)
#   NAKO_DESKTOP_RELEASE_DIR  Persistent state/cache dir (default: ~/.local/share/nako-desktop-release)
#   NAKO_SECRET_PROFILE       Nako vault profile (default: default)
#   MAC_CROSS_ZIG_BIN         Dir containing zig / python-zig (default: ~/.local/share/mac-cross/zigvenv/bin)
#   MACOS_SDK_ROOT            macOS SDK path (default: ~/.local/share/mac-cross/MacOSX26.1.sdk)
#   MACOSX_DEPLOYMENT_TARGET  macOS deployment target (default: 11.0)
#   ANDROID_HOME              Android SDK path (default: ~/.local/share/android-toolchain/sdk)
set -euo pipefail

export PATH="$HOME/.local/bin:$HOME/.cargo/bin:$PATH"

GH_REPO="${GH_REPO:-QuillDev/nako}"
DEFAULT_REPO_URL="git@github.com:QuillDev/nako.git"
REPO_URL="${REPO_URL:-$DEFAULT_REPO_URL}"
RELEASE_REF="${RELEASE_REF:-origin/develop}"
RELEASE_TAG="${RELEASE_TAG:-desktop-rune-canary}"
STATE_DIR="${NAKO_DESKTOP_RELEASE_DIR:-$HOME/.local/share/nako-desktop-release}"
NAKO_SECRET_PROFILE="${NAKO_SECRET_PROFILE:-default}"
MAC_CROSS_ZIG_BIN="${MAC_CROSS_ZIG_BIN:-$HOME/.local/share/mac-cross/zigvenv/bin}"
MACOS_SDK_ROOT="${MACOS_SDK_ROOT:-$HOME/.local/share/mac-cross/MacOSX26.1.sdk}"
MACOSX_DEPLOYMENT_TARGET="${MACOSX_DEPLOYMENT_TARGET:-11.0}"
ANDROID_HOME="${ANDROID_HOME:-$HOME/.local/share/android-toolchain/sdk}"
XWIN_CACHE_DIR="${XWIN_CACHE_DIR:-$HOME/.cache/cargo-xwin}"
DRY_RUN="${DRY_RUN:-0}"
FORCE="${FORCE:-0}"

WATCH_PATHS=(
  "portal/desktop"
  "scripts/release/publish-desktop-rune.sh"
  "scripts/release/package-desktop-rune-android.sh"
  "scripts/release/package-desktop-rune-macos.sh"
  "scripts/release/release-desktop-local.sh"
)

log() {
  printf '[%s] %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" >&2
}

usage() {
  cat <<'EOF'
usage: release-desktop-local.sh [--dry-run] [--force] [--ref <git-ref>]

Options:
  --dry-run       Build, package, and verify signing locally without publishing
  --force         Build even if the commit is already published or watched paths are unchanged
  --ref <ref>     Git ref to build (default: origin/develop)
  -h, --help      Show this help
EOF
}

parse_args() {
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --dry-run) DRY_RUN=1 ;;
      --force) FORCE=1 ;;
      --ref)
        shift
        [ "$#" -gt 0 ] || { echo "--ref requires a value" >&2; exit 1; }
        RELEASE_REF="$1"
        ;;
      -h|--help)
        usage
        exit 0
        ;;
      *)
        echo "unknown argument: $1" >&2
        usage >&2
        exit 1
        ;;
    esac
    shift
  done
}

require_cmd() {
  local cmd=$1
  if ! command -v "$cmd" >/dev/null 2>&1; then
    echo "required tool not found in PATH: $cmd" >&2
    exit 1
  fi
}

check_ci_not_running() {
  local phase=$1
  local active_runs
  active_runs=$(gh run list -R "$GH_REPO" -w desktop-rune-canary.yml --limit 10 --json status,databaseId,url \
    --jq '[.[] | select(.status != "completed")]')
  if [ "$(printf '%s' "$active_runs" | jq 'length')" -gt 0 ]; then
    local info
    info=$(printf '%s' "$active_runs" | jq -r 'map("\(.databaseId) (\(.status)) \(.url)") | join(", ")')
    log "[$phase] Refusing to publish while CI Desktop Rune Release is active: $info"
    exit 0
  fi
}

check_live_release() {
  local phase=$1
  local manifest="$WORK/live-latest-${phase}.json"
  if ! gh release download "$RELEASE_TAG" -R "$GH_REPO" -p "latest.json" -O "$manifest" >/dev/null 2>&1; then
    log "[$phase] No live latest.json on $RELEASE_TAG; proceeding"
    return 0
  fi

  local live_version live_published_at live_sha live_commit
  live_version=$(jq -r '.version // ""' "$manifest")
  live_published_at=$(jq -r '.published_at // ""' "$manifest")
  live_sha=""
  if [[ "$live_version" =~ canary\.[0-9]{14}\.([0-9a-f]{7,40})$ ]]; then
    live_sha="${BASH_REMATCH[1]}"
  fi

  live_commit=""
  if [ -n "$live_sha" ]; then
    if ! git -C "$REPO_DIR" cat-file -e "${live_sha}^{commit}" 2>/dev/null; then
      git -C "$REPO_DIR" fetch -q origin 2>/dev/null || true
    fi
    live_commit=$(git -C "$REPO_DIR" rev-parse --verify "${live_sha}^{commit}" 2>/dev/null || true)
  fi

  if [ -n "$live_commit" ]; then
    if [ "$TARGET_SHA" = "$live_commit" ]; then
      if [ "$FORCE" = "1" ]; then
        log "[$phase] Commit $SHORT_SHA is already live ($live_version); continuing because FORCE=1"
        return 0
      fi
      log "[$phase] Commit $SHORT_SHA is already published ($live_version); skipping"
      exit 0
    fi

    if git -C "$REPO_DIR" merge-base --is-ancestor "$TARGET_SHA" "$live_commit"; then
      log "[$phase] Target commit $SHORT_SHA is older than live release $live_version (${live_commit::7}); skipping"
      exit 0
    fi

    if [ "$phase" = "pre-build" ] && [ "$FORCE" != "1" ]; then
      if git -C "$REPO_DIR" merge-base --is-ancestor "$live_commit" "$TARGET_SHA"; then
        local changed
        changed=$(git -C "$REPO_DIR" diff --name-only "$live_commit" "$TARGET_SHA" -- "${WATCH_PATHS[@]}")
        if [ -z "$changed" ]; then
          log "[$phase] No desktop or release-script changes since ${live_commit::7}; skipping"
          exit 0
        fi
        log "[$phase] Watched changes since ${live_commit::7}: $(printf '%s' "$changed" | tr '\n' ' ')"
      fi
    fi
    return 0
  fi

  if [ -n "$live_published_at" ]; then
    local target_ts live_ts
    target_ts=$(git -C "$REPO_DIR" show -s --format=%ct "$TARGET_SHA")
    live_ts=$(date -u -d "$live_published_at" +%s 2>/dev/null || echo 0)
    if [ "$live_ts" -gt 0 ] && [ "$target_ts" -le "$live_ts" ] && [ "$FORCE" != "1" ]; then
      log "[$phase] Target commit timestamp ($target_ts) is not newer than live published_at ($live_published_at); skipping"
      exit 0
    fi
  fi
}

ensure_wasm_bindgen() {
  local wbg_ver wbg_bin
  wbg_ver=$(python3 -c 'import sys, tomllib; print(next(p["version"] for p in tomllib.load(open(sys.argv[1], "rb"))["package"] if p["name"] == "wasm-bindgen"))' "$REPO_DIR/portal/desktop/Cargo.lock")
  wbg_bin=$(command -v wasm-bindgen || true)
  if [ -n "$wbg_bin" ] && [ "$("$wbg_bin" --version | awk '{print $2}')" = "$wbg_ver" ]; then
    printf '%s' "$wbg_bin"
    return 0
  fi

  wbg_bin="$STATE_DIR/tools/wasm-bindgen-${wbg_ver}/wasm-bindgen"
  if [ ! -x "$wbg_bin" ]; then
    log "Installing wasm-bindgen ${wbg_ver} to match Cargo.lock"
    mkdir -p "$(dirname "$wbg_bin")"
    curl -fsSL "https://github.com/wasm-bindgen/wasm-bindgen/releases/download/${wbg_ver}/wasm-bindgen-${wbg_ver}-x86_64-unknown-linux-musl.tar.gz" \
      | tar -xz -C "$(dirname "$wbg_bin")" --strip-components=1 "wasm-bindgen-${wbg_ver}-x86_64-unknown-linux-musl/wasm-bindgen"
    chmod +x "$wbg_bin"
  fi
  printf '%s' "$wbg_bin"
}

main() {
  parse_args "$@"

  for cmd in git gh jq zip flock cargo cargo-xwin cargo-zigbuild minisign rcodesign kotlinc java keytool python3 curl tar; do
    require_cmd "$cmd"
  done
  if [ ! -x "$MAC_CROSS_ZIG_BIN/zig" ] && [ ! -x "$MAC_CROSS_ZIG_BIN/python-zig" ]; then
    echo "zig/python-zig not found in $MAC_CROSS_ZIG_BIN" >&2
    exit 1
  fi
  if [ ! -d "$MACOS_SDK_ROOT" ]; then
    echo "macOS SDK not found: $MACOS_SDK_ROOT" >&2
    exit 1
  fi
  if [ ! -d "$ANDROID_HOME" ]; then
    echo "Android SDK not found: $ANDROID_HOME" >&2
    exit 1
  fi

  mkdir -p "$STATE_DIR"
  LOCK_FILE="$STATE_DIR/release.lock"
  exec 9>"$LOCK_FILE"
  if ! flock -n 9; then
    log "Another desktop-rune local release is already running ($LOCK_FILE); exiting"
    exit 0
  fi

  WORK=$(mktemp -d)
  trap 'rm -rf "$WORK"' EXIT

  REPO_DIR="$STATE_DIR/repo"
  TARGET_DIR="$STATE_DIR/target"
  mkdir -p "$TARGET_DIR"

  if [ ! -d "$REPO_DIR/.git" ]; then
    log "Cloning $DEFAULT_REPO_URL into $REPO_DIR"
    git clone "$DEFAULT_REPO_URL" "$REPO_DIR"
  fi

  if [ "$REPO_URL" = "$DEFAULT_REPO_URL" ]; then
    git -C "$REPO_DIR" fetch -q --prune origin
    TARGET_SHA=$(git -C "$REPO_DIR" rev-parse --verify "${RELEASE_REF}^{commit}")
  else
    git -C "$REPO_DIR" fetch -q --prune origin 2>/dev/null || true
    git -C "$REPO_DIR" fetch -q "$REPO_URL" "$RELEASE_REF"
    TARGET_SHA=$(git -C "$REPO_DIR" rev-parse --verify "FETCH_HEAD^{commit}")
  fi
  SHORT_SHA="${TARGET_SHA::7}"

  if [ "$DRY_RUN" != "1" ]; then
    check_ci_not_running "pre-build"
  fi
  check_live_release "pre-build"

  log "Checking out clean tree at $SHORT_SHA"
  git -C "$REPO_DIR" checkout -q --detach --force "$TARGET_SHA"
  git -C "$REPO_DIR" clean -fdx -q

  PUBLISHED_AT=$(date -u +%Y-%m-%dT%H:%M:%SZ)
  VERSION_CODE=$(( $(date -u +%s) / 60 ))
  SUBJECT=$(git -C "$REPO_DIR" log -1 --format=%s)
  NOTES="${SUBJECT} (${SHORT_SHA})"
  BASE_VER=$(sed -nE 's/^version = "([0-9]+\.[0-9]+\.[0-9]+).*"/\1/p' "$REPO_DIR/portal/desktop/Cargo.toml" | head -n1)
  BASE_VER="${BASE_VER:-0.1.0}"
  VERSION="${BASE_VER}-canary.$(date -u +%Y%m%d%H%M%S).${SHORT_SHA}"

  if [ "$DRY_RUN" = "1" ]; then
    DIST_DIR="${DRY_RUN_OUT_DIR:-$STATE_DIR/dry-run-dist}"
    rm -rf "$DIST_DIR"
    mkdir -p "$DIST_DIR"
  else
    DIST_DIR="$WORK/dist"
    mkdir -p "$DIST_DIR"
  fi

  WIN_ZIP="$DIST_DIR/nako-desktop-rune-${VERSION}-windows-x64.zip"
  MAC_ZIP="$DIST_DIR/nako-desktop-rune-${VERSION}-macos-arm64.zip"
  WEB_ZIP="$DIST_DIR/nako-desktop-rune-${VERSION}-web.zip"
  ANDROID_APK="$DIST_DIR/nako-desktop-rune-${VERSION}-android-arm64.apk"

  export CARGO_INCREMENTAL=0
  export CARGO_NET_RETRY=5
  export CARGO_TARGET_DIR="$TARGET_DIR"

  log "Building $VERSION (notes: $NOTES)"

  # 1. Windows x64
  log "Building windows-x64..."
  (
    cd "$REPO_DIR/portal/desktop"
    XWIN_ARCH=x86_64 \
    XWIN_CACHE_DIR="$XWIN_CACHE_DIR" \
    NAKO_DESKTOP_VERSION="$VERSION" \
    cargo xwin build --release --locked --target x86_64-pc-windows-msvc --bin nako-desktop-rune
  )
  zip -j -q "$WIN_ZIP" "$TARGET_DIR/x86_64-pc-windows-msvc/release/nako-desktop-rune.exe"
  log "Packaged $WIN_ZIP ($(stat -c %s "$WIN_ZIP") bytes)"

  # 2. macOS arm64 (cross-built)
  log "Building macos-arm64..."
  (
    cd "$REPO_DIR/portal/desktop"
    PATH="$MAC_CROSS_ZIG_BIN:$PATH" \
    SDKROOT="$MACOS_SDK_ROOT" \
    MACOSX_DEPLOYMENT_TARGET="$MACOSX_DEPLOYMENT_TARGET" \
    NAKO_DESKTOP_VERSION="$VERSION" \
    cargo zigbuild --release --locked --target aarch64-apple-darwin --bin nako-desktop-rune
  )
  VERSION="$VERSION" \
  BIN_PATH="$TARGET_DIR/aarch64-apple-darwin/release/nako-desktop-rune" \
  OUT_ZIP="$MAC_ZIP" \
  bash "$REPO_DIR/scripts/release/package-desktop-rune-macos.sh"

  # 3. Web (wasm32)
  log "Building web..."
  WBG_BIN=$(ensure_wasm_bindgen)
  (
    cd "$REPO_DIR/portal/desktop"
    NAKO_DESKTOP_VERSION="$VERSION" \
    cargo rustc --release --locked --target wasm32-unknown-unknown --lib --crate-type cdylib
  )
  WEB_STAGE="$WORK/web-dist"
  mkdir -p "$WEB_STAGE"
  "$WBG_BIN" --target web --remove-name-section --out-dir "$WEB_STAGE" --out-name app \
    "$TARGET_DIR/wasm32-unknown-unknown/release/nako_desktop_rune.wasm"
  RUNE_WEB_ASSETS=$(
    cd "$REPO_DIR/portal/desktop" && cargo metadata --format-version 1 --offline --filter-platform wasm32-unknown-unknown | python3 -c '
import json, os, sys
m = json.load(sys.stdin)
for p in m["packages"]:
    if p["name"] == "rune":
        d = os.path.join(os.path.dirname(p["manifest_path"]), "assets", "web")
        if os.path.isdir(d):
            print(d)
            break
'
  )
  if [ -n "$RUNE_WEB_ASSETS" ]; then
    cp "$RUNE_WEB_ASSETS"/Inter-Regular.ttf "$RUNE_WEB_ASSETS"/Inter-Medium.ttf "$RUNE_WEB_ASSETS"/Inter-SemiBold.ttf "$WEB_STAGE/"
  fi
  cat > "$WEB_STAGE/index.html" <<'HTML'
<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no,viewport-fit=cover">
<meta name="color-scheme" content="light dark">
<title>Nako</title>
<style>html,body{margin:0;width:100%;height:100%;overflow:hidden;overscroll-behavior:none;touch-action:none}#status{font:16px system-ui;padding:24px}</style>
<div id="status">Loading…</div>
<script type="module" src="./boot.js"></script>
</html>
HTML
  cat > "$WEB_STAGE/boot.js" <<'JS'
import init from './app.js';
try {
    await init();
    document.querySelector('#status').remove();
} catch (error) {
    document.querySelector('#status').textContent = String(error);
    console.error(error);
}
JS
  (cd "$WEB_STAGE" && zip -r -q "$WEB_ZIP" .)
  log "Packaged $WEB_ZIP ($(stat -c %s "$WEB_ZIP") bytes)"

  # 4. Android arm64
  log "Building android-arm64..."
  NDK="${ANDROID_NDK_LATEST_HOME:-${ANDROID_NDK_HOME:-}}"
  if [ -z "$NDK" ] && [ -d "$ANDROID_HOME/ndk" ]; then
    NDK="$(ls -1d "$ANDROID_HOME"/ndk/* 2>/dev/null | sort -V | tail -n 1)"
  fi
  if [ -z "$NDK" ] || [ ! -d "$NDK" ]; then
    echo "Android NDK not found under $ANDROID_HOME/ndk" >&2
    exit 1
  fi
  NDK_BIN="$NDK/toolchains/llvm/prebuilt/linux-x86_64/bin"
  ANDROID_CC="$NDK_BIN/aarch64-linux-android26-clang"
  if [ ! -x "$ANDROID_CC" ]; then
    ANDROID_CC="$(ls -1 "$NDK_BIN"/aarch64-linux-android*-clang 2>/dev/null | sort -V | head -n 1)"
  fi
  (
    cd "$REPO_DIR/portal/desktop"
    CC_aarch64_linux_android="$ANDROID_CC" \
    AR_aarch64_linux_android="$NDK_BIN/llvm-ar" \
    CARGO_TARGET_AARCH64_LINUX_ANDROID_LINKER="$ANDROID_CC" \
    NAKO_DESKTOP_VERSION="$VERSION" \
    cargo rustc --release --locked --target aarch64-linux-android --lib --crate-type cdylib
  )

  android_pkg_cmd=(bash "$REPO_DIR/scripts/release/package-desktop-rune-android.sh")
  if [ -z "${NAKO_RUNE_ANDROID_KEYSTORE_PASSWORD:-}" ]; then
    android_pkg_cmd=(nako secret run --profile "$NAKO_SECRET_PROFILE" NAKO_RUNE_ANDROID_KEYSTORE_PASSWORD -- "${android_pkg_cmd[@]}")
  fi
  if [ -z "${NAKO_RUNE_ANDROID_KEYSTORE:-}" ]; then
    android_pkg_cmd=(nako secret run --profile "$NAKO_SECRET_PROFILE" NAKO_RUNE_ANDROID_KEYSTORE -- "${android_pkg_cmd[@]}")
  fi
  VERSION="$VERSION" \
  VERSION_CODE="$VERSION_CODE" \
  SO_PATH="$TARGET_DIR/aarch64-linux-android/release/libnako_desktop_rune.so" \
  OUT_APK="$ANDROID_APK" \
  ANDROID_HOME="$ANDROID_HOME" \
  ANDROID_NDK_HOME="$NDK" \
  "${android_pkg_cmd[@]}"

  if [ "$DRY_RUN" = "1" ]; then
    log "DRY_RUN=1: verifying minisign key against portal/desktop/pubkey.txt"
    dry_verify_cmd=(
      bash -euo pipefail -c '
        work=$(mktemp -d)
        trap "rm -rf \"$work\"" EXIT
        printf "%s" "$NAKO_UPDATER_KEY" | base64 -d > "$work/updater.key"
        chmod 600 "$work/updater.key"
        base64 -d "$1" > "$work/updater.pub"
        printf "%s\n" "$NAKO_UPDATER_KEY_PASSWORD" | minisign -Sm "$2" -s "$work/updater.key" -x "$work/test.minisig" >/dev/null
        minisign -Vm "$2" -p "$work/updater.pub" -x "$work/test.minisig" >/dev/null
      ' _ "$REPO_DIR/portal/desktop/pubkey.txt" "$WIN_ZIP"
    )
    if [ -z "${NAKO_UPDATER_KEY_PASSWORD:-}" ]; then
      dry_verify_cmd=(nako secret run --profile "$NAKO_SECRET_PROFILE" NAKO_UPDATER_KEY_PASSWORD -- "${dry_verify_cmd[@]}")
    fi
    if [ -z "${NAKO_UPDATER_KEY:-}" ]; then
      dry_verify_cmd=(nako secret run --profile "$NAKO_SECRET_PROFILE" NAKO_UPDATER_KEY -- "${dry_verify_cmd[@]}")
    fi
    "${dry_verify_cmd[@]}"
    log "DRY_RUN=1 complete. Artifacts written to $DIST_DIR:"
    ls -lh "$WIN_ZIP" "$MAC_ZIP" "$WEB_ZIP" "$ANDROID_APK" >&2
    exit 0
  fi

  # Re-check guards right before publishing so we never race CI or overwrite a newer build.
  check_ci_not_running "pre-publish"
  check_live_release "pre-publish"

  log "Publishing $VERSION to $GH_REPO ($RELEASE_TAG)..."
  pub_cmd=(
    bash "$REPO_DIR/scripts/release/publish-desktop-rune.sh"
    "windows-x64=$WIN_ZIP"
    "macos-arm64=$MAC_ZIP"
    "web=$WEB_ZIP"
    "android-arm64=$ANDROID_APK"
  )
  if [ -z "${NAKO_UPDATER_KEY_PASSWORD:-}" ]; then
    pub_cmd=(nako secret run --profile "$NAKO_SECRET_PROFILE" NAKO_UPDATER_KEY_PASSWORD -- "${pub_cmd[@]}")
  fi
  if [ -z "${NAKO_UPDATER_KEY:-}" ]; then
    pub_cmd=(nako secret run --profile "$NAKO_SECRET_PROFILE" NAKO_UPDATER_KEY -- "${pub_cmd[@]}")
  fi
  GH_TOKEN="${GH_TOKEN:-$(gh auth token)}" \
  GH_REPO="$GH_REPO" \
  RELEASE_TAG="$RELEASE_TAG" \
  VERSION="$VERSION" \
  PUBLISHED_AT="$PUBLISHED_AT" \
  NOTES="$NOTES" \
  IS_PRERELEASE="true" \
  GITHUB_SHA="$TARGET_SHA" \
  "${pub_cmd[@]}"

  printf 'Published Desktop Rune canary %s (%s)\n' "$VERSION" "$NOTES"
}

main "$@"
