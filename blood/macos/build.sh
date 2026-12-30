#!/usr/bin/env bash
# Builds the Apple silicon app on Linux: build.sh <version> <output folder>. Leaves an unsigned Nako.app there.
# Needs clang, lld, LLVM tools and a macOS SDK, which MAC_SDK names.
set -euo pipefail
mkdir -p "$2"
out=$(cd "$2" && pwd)
cd "$(dirname "$0")/.."
version=$1
[[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$ ]] || exit 1
export MAC_SDK=${MAC_SDK:-$HOME/.local/share/mac-cross/MacOSX26.1.sdk}
[[ -d $MAC_SDK ]] || { echo "no macOS SDK at $MAC_SDK" >&2; exit 1; }
work=$(mktemp -d); trap 'rm -rf "$work"' EXIT

install -m755 macos/cc.sh "$work/cc"
contents=$work/Nako.app/Contents
mkdir -p "$contents/MacOS" "$contents/Resources/fonts"
SDKROOT=$MAC_SDK BLOOD_CC=$work/cc BLOOD_RELEASE_CC=${BLOOD_RELEASE_CC:-libllvm} "${BLOOD:-blood}" build desktop --opt 1 --target macos-arm64 -o "$contents/MacOS/Nako"
if llvm-otool -L "$contents/MacOS/Nako" | tail -n +2 | grep -vE '^\s+(/System/|/usr/lib/)'; then echo "unbundled library" >&2; exit 1; fi
cp desktop/fonts/{*.ttf,*LICENSE.txt} "$contents/Resources/fonts/"
cp desktop/{nako,antigravity}.png "$contents/Resources/"
cp macos/Nako.icns "$contents/Resources/"
# Three numeric components, ordered to the nearest ten seconds.
ticks=$(( ($(date -u +%s) - 1577836800) / 10 ))
cat >"$contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleExecutable</key><string>Nako</string>
<key>CFBundleName</key><string>Nako</string>
<key>CFBundleIdentifier</key><string>moe.quill.nako.blood</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleIconFile</key><string>Nako.icns</string>
<key>CFBundleShortVersionString</key><string>${version%%-*}</string>
<key>CFBundleVersion</key><string>$((ticks / 10000)).$((ticks / 100 % 100)).$((ticks % 100))</string>
<key>NakoVersion</key><string>$version</string>
<key>LSMinimumSystemVersion</key><string>15.0</string>
<key>NSMicrophoneUsageDescription</key><string>Nako listens while you talk to it.</string>
<key>NSHighResolutionCapable</key><true/>
</dict></plist>
PLIST
chmod -R a+rX "$work/Nako.app"
rm -rf "$out/Nako.app"
mv "$work/Nako.app" "$out/"
