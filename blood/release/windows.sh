#!/usr/bin/env bash
# Builds, signs and publishes the Windows app as <version>. --dry-run <folder> leaves the zip there instead.
# Needs Microsoft's SDK as cargo-xwin unpacks it, in XWIN or its usual cache.
set -euo pipefail
umask 077
version=$1 platform=blood-windows-x64
export GH_REPO=QuillDev/nako RELEASE_TAG=blood-windows-nightly
cd "$(dirname "$0")/.."
x=${XWIN:-$HOME/.cache/cargo-xwin/xwin}
[[ -d $x/sdk/include && -d $x/crt/include ]] || { echo "No Windows SDK in $x. Run cargo xwin cache xwin first" >&2; exit 1; }
work=$(mktemp -d); trap 'rm -rf "$work"' EXIT
name=nako-$version-$platform app=$work/$name
mkdir -p "$app/fonts"
LIB="$x/crt/lib/x86_64;$x/sdk/lib/um/x86_64;$x/sdk/lib/ucrt/x86_64" \
  INCLUDE="$x/crt/include;$x/sdk/include/ucrt;$x/sdk/include/um;$x/sdk/include/shared;$x/sdk/include/winrt" \
  CPATH="$x/crt/include:$x/sdk/include/ucrt:$x/sdk/include/um:$x/sdk/include/shared:$x/sdk/include/winrt" \
  blood build desktop --target x86_64-pc-windows-msvc -o "$app/nako.exe"
python3 windows/no_console.py "$app/nako.exe"
cp desktop/fonts/*.ttf desktop/fonts/Inter-LICENSE.txt "$app/fonts/"
cp desktop/{nako,antigravity}.png windows/README.txt "$app/"
echo "$version" >"$app/VERSION"
(cd "$work" && zip -q -r "$name.zip" "$name")
if [[ ${2:-} == --dry-run ]]; then cp "$work/$name.zip" "$3/"; echo "built $3/$name.zip"; exit 0; fi
gh release view "$RELEASE_TAG" -R "$GH_REPO" >/dev/null 2>&1 || gh release create "$RELEASE_TAG" -R "$GH_REPO" --prerelease --latest=false --title "Nako Blood for Windows" --notes ""
GH_TOKEN=$(gh auth token) VERSION=$version PUBLISHED_AT=$(date -u +%Y-%m-%dT%H:%M:%SZ) NOTES=$(git log -1 --format='%s (%h)') \
  nako secret run NAKO_UPDATER_KEY_PASSWORD -- nako secret run NAKO_UPDATER_KEY -- bash ../scripts/release/publish-desktop-rune.sh "$platform=$work/$name.zip"
