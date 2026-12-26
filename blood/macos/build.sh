#!/usr/bin/env bash
# Builds the Apple silicon app on Linux: build.sh <version> <output folder>. Leaves an unsigned Nako.app there.
# Needs clang, lld, Pillow and a macOS SDK, which MAC_SDK names.
set -euo pipefail
mkdir -p "$2"
out=$(cd "$2" && pwd)
cd "$(dirname "$0")/.."
version=$1
[[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$ ]] || exit 1
export MAC_SDK=${MAC_SDK:-$HOME/.local/share/mac-cross/MacOSX26.1.sdk}
[[ -d $MAC_SDK ]] || { echo "no macOS SDK at $MAC_SDK" >&2; exit 1; }
work=$(mktemp -d); trap 'rm -rf "$work"' EXIT

# Homebrew's OpenSSL 4.1.1 for macOS 15. Only the static libraries are kept, so the app carries no others.
sha=5113ce59c9aa7434c1bc3fd30e0c6d8d37454e345d1dba5fbe2d0492a88fc8b9
export MAC_OPENSSL=${XDG_CACHE_HOME:-$HOME/.cache}/nako-mac-deps/$sha
if [[ ! -d $MAC_OPENSSL ]]; then
  curl -fsSL --retry 3 --max-time 300 -H 'Authorization: Bearer QQ==' -o "$work/openssl.tgz" "https://ghcr.io/v2/homebrew/core/openssl/4/blobs/sha256:$sha"
  echo "$sha  $work/openssl.tgz" | sha256sum -c --quiet
  mkdir "$work/bottle" "$work/openssl" "$work/openssl/lib"
  tar xzf "$work/openssl.tgz" -C "$work/bottle" --strip-components 2
  cp -r "$work/bottle/include" "$work/bottle/LICENSE.txt" "$work/openssl/"
  cp "$work"/bottle/lib/lib{ssl,crypto}.a "$work/openssl/lib/"
  mkdir -p "$(dirname "$MAC_OPENSSL")"
  mv -T "$work/openssl" "$MAC_OPENSSL"
fi

export MAC_AVAILABLE=$work/available.o
clang --target=arm64-apple-macosx15.0 -isysroot "$MAC_SDK" -O2 -Wall -Wextra -c macos/available.c -o "$MAC_AVAILABLE"
install -m755 macos/cc.sh "$work/cc"
contents=$work/Nako.app/Contents
mkdir -p "$contents/MacOS" "$contents/Resources/fonts"
SDKROOT=$MAC_SDK BLOOD_CC=$work/cc "${BLOOD:-blood}" build desktop --target macos-arm64 -o "$contents/MacOS/Nako"
if llvm-otool -L "$contents/MacOS/Nako" | tail -n +2 | grep -vE '^\s+(/System/|/usr/lib/)'; then echo "unbundled library" >&2; exit 1; fi
cp desktop/fonts/{*.ttf,*LICENSE.txt} "$contents/Resources/fonts/"
cp desktop/{nako,antigravity}.png "$contents/Resources/"
cp "$MAC_OPENSSL/LICENSE.txt" "$contents/Resources/OpenSSL-LICENSE.txt"
python3 -I -c 'import sys; from PIL import Image; Image.open(sys.argv[1]).convert("RGBA").resize((1024, 1024)).save(sys.argv[2])' desktop/nako.png "$contents/Resources/Nako.icns"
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
<key>NSHighResolutionCapable</key><true/>
</dict></plist>
PLIST
chmod -R a+rX "$work/Nako.app"
rm -rf "$out/Nako.app"
mv "$work/Nako.app" "$out/"
