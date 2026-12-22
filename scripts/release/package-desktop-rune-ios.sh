#!/usr/bin/env bash
# Packages a built `libnako_desktop_rune.a` into a verified iOS `.app` bundle and `.ipa`.
# Modeled on scripts/release/package-desktop-rune-android.sh.
#
# Required env:
#   VERSION                  App version string (e.g. 0.1.0-canary.20261218.abcdef1; leading X.Y.Z used for CFBundleShortVersionString)
#   BUILD_NUMBER             Monotonically increasing integer CFBundleVersion
#   LIB_PATH                 Path to built libnako_desktop_rune.a
#   OUT_IPA                  Output path for the packaged .ipa
# Optional env:
#   IOS_TARGET               Rust target triple: aarch64-apple-ios (default) or aarch64-apple-ios-sim
#   CONFIGURATION            Xcode build configuration: Release (default) or Debug
#   BUNDLE_ID                CFBundleIdentifier (default: bot.nako.rune)
#   DEPLOYMENT_TARGET        Minimum iOS version (default: 15.0)
#   DEVELOPMENT_TEAM         Apple Developer / Personal Team ID for automatic Xcode signing
#   SIGN_IDENTITY            Explicit codesign identity (overrides Xcode automatic signing; defaults to "-" on simulator)
#   PROVISIONING_PROFILE     Path to .mobileprovision to embed as embedded.mobileprovision
#   ENTITLEMENTS             Path to entitlements plist passed to codesign when SIGN_IDENTITY is set
#   ALLOW_PROVISIONING_UPDATES  Set to 1 to pass -allowProvisioningUpdates to xcodebuild
#   OUT_APP                  Optional path to also copy the built Nako.app bundle
set -euo pipefail

: "${VERSION:?VERSION required}"
: "${BUILD_NUMBER:?BUILD_NUMBER required}"
: "${LIB_PATH:?LIB_PATH required}"
: "${OUT_IPA:?OUT_IPA required}"

if [ "$(uname -s)" != "Darwin" ]; then
  echo "macOS with Xcode is required to package iOS builds" >&2
  exit 1
fi

IOS_TARGET=${IOS_TARGET:-aarch64-apple-ios}
CONFIGURATION=${CONFIGURATION:-Release}
BUNDLE_ID=${BUNDLE_ID:-bot.nako.rune}
DEPLOYMENT_TARGET=${DEPLOYMENT_TARGET:-15.0}

case "$IOS_TARGET" in
  aarch64-apple-ios)
    SDK="iphoneos"
    ARCH="arm64"
    IS_SIM=0
    ;;
  aarch64-apple-ios-sim)
    SDK="iphonesimulator"
    ARCH="arm64"
    IS_SIM=1
    ;;
  x86_64-apple-ios-sim)
    SDK="iphonesimulator"
    ARCH="x86_64"
    IS_SIM=1
    ;;
  *)
    echo "unsupported IOS_TARGET: $IOS_TARGET (expected aarch64-apple-ios, aarch64-apple-ios-sim, or x86_64-apple-ios-sim)" >&2
    exit 1
    ;;
esac

if [ ! -f "$LIB_PATH" ]; then
  echo "static library not found: $LIB_PATH" >&2
  exit 1
fi

for tool in xcodegen xcodebuild codesign zip plutil; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    echo "required iOS build tool missing: $tool" >&2
    exit 1
  fi
done

# Apple requires CFBundleShortVersionString to be dot-separated numeric components (e.g. 0.1.0).
SHORT_VERSION="$(printf '%s' "$VERSION" | sed -E 's/^([0-9]+(\.[0-9]+){0,2}).*/\1/')"
if ! printf '%s' "$SHORT_VERSION" | grep -Eq '^[0-9]+(\.[0-9]+){0,2}$'; then
  SHORT_VERSION="0.1.0"
fi

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
IOS_DIR="$ROOT/clients/ios"

WORK="$(mktemp -d "${TMPDIR:-/tmp}/nako-ios-pkg.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT

echo "Verifying required symbols in $LIB_PATH..."
NM_BIN="$(xcrun --find nm)"
"$NM_BIN" -gjU "$LIB_PATH" > "$WORK/syms.txt" 2>/dev/null || true
for sym in _nako_ios_create_view _rune_ios_view_pause _rune_ios_open_url; do
  if ! grep -Fxq "$sym" "$WORK/syms.txt"; then
    echo "required symbol missing from $LIB_PATH: $sym" >&2
    exit 1
  fi
done

mkdir -p "$WORK/lib" "$WORK/ios" "$WORK/DerivedData" "$WORK/Payload"
cp "$LIB_PATH" "$WORK/lib/libnako_desktop_rune.a"
cp -R "$IOS_DIR/Sources" "$IOS_DIR/Resources" "$IOS_DIR/project.yml" "$WORK/ios/"

echo "Generating Xcode project..."
(cd "$WORK/ios" && xcodegen generate --quiet)

XCODE_ARGS=(
  -project "$WORK/ios/Nako.xcodeproj"
  -scheme Nako
  -configuration "$CONFIGURATION"
  -sdk "$SDK"
  -arch "$ARCH"
  -derivedDataPath "$WORK/DerivedData"
  "NAKO_RUST_LIB_DIR=$WORK/lib"
  "PRODUCT_BUNDLE_IDENTIFIER=$BUNDLE_ID"
  "MARKETING_VERSION=$SHORT_VERSION"
  "CURRENT_PROJECT_VERSION=$BUILD_NUMBER"
  "IPHONEOS_DEPLOYMENT_TARGET=$DEPLOYMENT_TARGET"
)

if [ -n "${SIGN_IDENTITY:-}" ]; then
  # Build unsigned and apply explicit codesign below (mirrors apksigner step on Android).
  XCODE_ARGS+=(CODE_SIGNING_ALLOWED=NO)
elif [ -n "${DEVELOPMENT_TEAM:-}" ] && [ "$IS_SIM" -eq 0 ]; then
  XCODE_ARGS+=(
    "DEVELOPMENT_TEAM=$DEVELOPMENT_TEAM"
    CODE_SIGN_STYLE=Automatic
  )
  if [ "${ALLOW_PROVISIONING_UPDATES:-0}" = "1" ]; then
    XCODE_ARGS+=(-allowProvisioningUpdates)
  fi
else
  XCODE_ARGS+=(CODE_SIGNING_ALLOWED=NO)
fi

echo "Building Nako.app ($CONFIGURATION, $SDK, $ARCH, v$SHORT_VERSION build $BUILD_NUMBER)..."
xcodebuild "${XCODE_ARGS[@]}" build

APP_DIR="$WORK/DerivedData/Build/Products/${CONFIGURATION}-${SDK}/Nako.app"
if [ ! -d "$APP_DIR" ]; then
  echo "built app bundle not found: $APP_DIR" >&2
  exit 1
fi

plutil -lint "$APP_DIR/Info.plist" >/dev/null

if [ -n "${PROVISIONING_PROFILE:-}" ]; then
  if [ ! -f "$PROVISIONING_PROFILE" ]; then
    echo "provisioning profile not found: $PROVISIONING_PROFILE" >&2
    exit 1
  fi
  cp "$PROVISIONING_PROFILE" "$APP_DIR/embedded.mobileprovision"
fi

if [ -n "${SIGN_IDENTITY:-}" ]; then
  SIGN_ARGS=(--force --sign "$SIGN_IDENTITY")
  if [ "$SIGN_IDENTITY" = "-" ]; then
    SIGN_ARGS+=(--timestamp=none)
  fi
  if [ -n "${ENTITLEMENTS:-}" ]; then
    if [ ! -f "$ENTITLEMENTS" ]; then
      echo "entitlements plist not found: $ENTITLEMENTS" >&2
      exit 1
    fi
    SIGN_ARGS+=(--entitlements "$ENTITLEMENTS")
  fi
  echo "Signing $APP_DIR (identity: $SIGN_IDENTITY)..."
  codesign "${SIGN_ARGS[@]}" "$APP_DIR"
  codesign --verify --strict "$APP_DIR"
elif [ "$IS_SIM" -eq 1 ]; then
  echo "Ad-hoc signing simulator bundle..."
  codesign --force --sign - --timestamp=none "$APP_DIR"
  codesign --verify --strict "$APP_DIR"
elif [ -n "${DEVELOPMENT_TEAM:-}" ]; then
  codesign --verify --strict "$APP_DIR"
else
  echo "Note: device bundle is unsigned (set DEVELOPMENT_TEAM or SIGN_IDENTITY to sign for device)."
fi

if [ -n "${OUT_APP:-}" ]; then
  rm -rf "$OUT_APP"
  mkdir -p "$(dirname "$OUT_APP")"
  cp -R "$APP_DIR" "$OUT_APP"
  echo "Copied app bundle: $OUT_APP"
fi

mkdir -p "$(dirname "$OUT_IPA")"
IPA_ABS="$(cd "$(dirname "$OUT_IPA")" && pwd)/$(basename "$OUT_IPA")"
cp -R "$APP_DIR" "$WORK/Payload/Nako.app"
rm -f "$IPA_ABS"
(cd "$WORK" && zip -qry "$IPA_ABS" Payload)

SIZE="$(stat -f %z "$IPA_ABS")"
echo "Packaged iOS IPA: $IPA_ABS ($SIZE bytes)"
