#!/usr/bin/env bash
# On Apple silicon: build.sh <version> <output folder> [--release]. Local builds are ad hoc only.
set -euo pipefail
mkdir -p "$2"
out=$(cd "$2" && pwd)
cd "$(dirname "$0")/.."
version=$1
[[ $(uname -sm) == 'Darwin arm64' && $version =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$ ]] || exit 1
sign=(--force --sign -)
case ${3:-} in
  --release)
    : "${NAKO_MAC_IDENTITY:?Developer ID Application identity required}" "${NAKO_MAC_NOTARY_PROFILE:?notarytool profile required}"
    [[ $NAKO_MAC_IDENTITY == 'Developer ID Application: '* ]] || exit 1
    sign=(--force --sign "$NAKO_MAC_IDENTITY" --options runtime --timestamp) ;;
  '') ;;
  *) exit 1 ;;
esac
work=$(mktemp -d); trap 'rm -rf "$work"' EXIT
app=$work/image/Nako.app
contents=$app/Contents
exe=$contents/MacOS/Nako
resources=$contents/Resources
libs=$contents/Frameworks
icons=$work/Nako.iconset
mkdir -p "$contents/MacOS" "$resources/fonts" "$libs" "$icons"
"${BLOOD:-blood}" build desktop -o "$exe"
cp desktop/fonts/{*.ttf,*LICENSE.txt} "$resources/fonts/"
cp desktop/{nako,antigravity}.png "$resources/"
cp /opt/homebrew/opt/openssl/LICENSE.txt "$resources/OpenSSL-LICENSE.txt"
for size in 16 32 128 256 512; do
  sips -z "$size" "$size" desktop/nako.png --out "$icons/icon_${size}x${size}.png" >/dev/null
  sips -z $((2*size)) $((2*size)) desktop/nako.png --out "$icons/icon_${size}x${size}@2x.png" >/dev/null
done
iconutil -c icns "$icons" -o "$resources/Nako.icns"

# Homebrew's ssl library can refer to crypto through a different prefix than the executable.
links() { otool -L "$1" | awk 'NR > 1 {print $1}'; }
for lib in $(links "$exe" | grep '^/opt/homebrew/'); do
  cp -L "$lib" "$libs/"
  chmod 755 "$libs/${lib##*/}"
  install_name_tool -id "@rpath/${lib##*/}" "$libs/${lib##*/}"
done
for file in "$libs"/*.dylib "$exe"; do
  for dep in $(links "$file"); do
    case $dep in
      /opt/homebrew/*) test -f "$libs/${dep##*/}"; install_name_tool -change "$dep" "@executable_path/../Frameworks/${dep##*/}" "$file" ;;
      /System/*|/usr/lib/*|@rpath/"${file##*/}") ;;
      *) echo "unbundled library: $dep" >&2; exit 1 ;;
    esac
  done
done
minimum=$(for file in "$exe" "$libs"/*.dylib; do vtool -show-build "$file"; done | awk '/minos/ {if ($2+0>m) m=$2} END {print m}')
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
<key>LSMinimumSystemVersion</key><string>$minimum</string>
<key>NSHighResolutionCapable</key><true/>
</dict></plist>
PLIST
chmod -R a+rX "$app"
for lib in "$libs"/*.dylib; do codesign "${sign[@]}" "$lib"; done
codesign "${sign[@]}" "$app"
codesign --verify --strict --deep "$app"
notarize() {
  xcrun notarytool submit "$1" --keychain-profile "$NAKO_MAC_NOTARY_PROFILE" --wait
  xcrun stapler staple "$2"
  xcrun stapler validate "$2"
}
if [[ ${3:-} == --release ]]; then
  ditto -c -k --keepParent "$app" "$work/submit.zip"
  notarize "$work/submit.zip" "$app"
fi
zip=nako-$version-blood-macos-arm64.zip
ditto -c -k --keepParent "$app" "$work/$zip"
ln -s /Applications "$work/image/Applications"
hdiutil create -quiet -volname Nako -srcfolder "$work/image" -format UDZO "$work/Nako.dmg"
if [[ ${3:-} == --release ]]; then
  codesign --sign "$NAKO_MAC_IDENTITY" --timestamp "$work/Nako.dmg"
  notarize "$work/Nako.dmg" "$work/Nako.dmg"
fi
mv "$work/$zip" "$work/Nako.dmg" "$out/"
