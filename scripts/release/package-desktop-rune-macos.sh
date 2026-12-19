#!/usr/bin/env bash
# Packages a built `nako-desktop-rune` macOS binary into a signed `Nako.app` bundle zip.
#
# Required env:
#   VERSION   App version string (e.g. 0.1.0-canary.20261208175528.e4c6aac)
#   BIN_PATH  Path to built nako-desktop-rune binary
#   OUT_ZIP   Output path for the packaged .zip containing Nako.app
# Optional env:
#   ICON_PATH Path to .icns app icon (defaults to clients/icons/icon.icns)
set -euo pipefail

: "${VERSION:?VERSION required}"
: "${BIN_PATH:?BIN_PATH required}"
: "${OUT_ZIP:?OUT_ZIP required}"

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
ICON_PATH="${ICON_PATH:-$ROOT/clients/icons/icon.icns}"

if [ ! -f "$BIN_PATH" ]; then
  echo "macOS binary not found: $BIN_PATH" >&2
  exit 1
fi
if [ ! -f "$ICON_PATH" ]; then
  echo "macOS app icon not found: $ICON_PATH" >&2
  exit 1
fi

xml_escape() {
  printf '%s' "$1" | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g'
}

ESC_VERSION="$(xml_escape "$VERSION")"

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

APP_DIR="$WORK/Nako.app"
mkdir -p "$APP_DIR/Contents/MacOS" "$APP_DIR/Contents/Resources"

cp "$BIN_PATH" "$APP_DIR/Contents/MacOS/nako-desktop-rune"
chmod 755 "$APP_DIR/Contents/MacOS/nako-desktop-rune"
cp "$ICON_PATH" "$APP_DIR/Contents/Resources/AppIcon.icns"

cat > "$APP_DIR/Contents/Info.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>CFBundleDevelopmentRegion</key>
	<string>en</string>
	<key>CFBundleDisplayName</key>
	<string>Nako</string>
	<key>CFBundleExecutable</key>
	<string>nako-desktop-rune</string>
	<key>CFBundleIconFile</key>
	<string>AppIcon</string>
	<key>CFBundleIdentifier</key>
	<string>bot.nako.desktop.rune</string>
	<key>CFBundleInfoDictionaryVersion</key>
	<string>6.0</string>
	<key>CFBundleName</key>
	<string>Nako</string>
	<key>CFBundlePackageType</key>
	<string>APPL</string>
	<key>CFBundleShortVersionString</key>
	<string>${ESC_VERSION}</string>
	<key>CFBundleVersion</key>
	<string>${ESC_VERSION}</string>
	<key>LSApplicationCategoryType</key>
	<string>public.app-category.productivity</string>
	<key>LSMinimumSystemVersion</key>
	<string>11.0</string>
	<key>NSHighResolutionCapable</key>
	<true/>
	<key>NSMicrophoneUsageDescription</key>
	<string>Nako uses the microphone for voice dictation and Skydive calls.</string>
	<key>NSSupportsAutomaticGraphicsSwitching</key>
	<true/>
</dict>
</plist>
EOF

if [ "$(uname -s)" = "Darwin" ]; then
  codesign --force --deep --sign - "$APP_DIR"
  codesign --verify --deep --strict "$APP_DIR"
elif command -v rcodesign >/dev/null 2>&1; then
  rcodesign sign "$APP_DIR"
else
  echo "rcodesign is required to ad-hoc sign Nako.app on $(uname -s)" >&2
  exit 1
fi

OUT_ZIP_ABS="$(mkdir -p "$(dirname "$OUT_ZIP")" && cd "$(dirname "$OUT_ZIP")" && pwd)/$(basename "$OUT_ZIP")"
rm -f "$OUT_ZIP_ABS"
(cd "$WORK" && zip -r -y -q "$OUT_ZIP_ABS" Nako.app)

echo "Packaged macOS app bundle zip: $OUT_ZIP_ABS ($(wc -c < "$OUT_ZIP_ABS" | tr -d ' ') bytes)"
