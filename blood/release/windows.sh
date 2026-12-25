#!/usr/bin/env bash
# Builds, signs and publishes the Windows app as <version>. Installed apps update themselves from here.
# --dry-run <folder> leaves the zip there instead.
set -euo pipefail
umask 077
version=$1 platform=blood-windows-x64
export GH_REPO=QuillDev/nako RELEASE_TAG=blood-windows-nightly
cd "$(dirname "$0")/.."
work=$(mktemp -d); trap 'rm -rf "$work"' EXIT
bash windows/build.sh "$version" "$work/Nako.exe"
# The app checks this name, which is part of what gets signed.
zip=$work/nako-$version-$platform.zip
(cd "$work" && zip -q "$zip" Nako.exe)
if [[ ${2:-} == --dry-run ]]; then cp "$zip" "$3/"; echo "built $3/$(basename "$zip")"; exit 0; fi
gh release view "$RELEASE_TAG" -R "$GH_REPO" >/dev/null 2>&1 || gh release create "$RELEASE_TAG" -R "$GH_REPO" --prerelease --latest=false --title "Nako Blood for Windows" --notes ""
GH_TOKEN=$(gh auth token) VERSION=$version PUBLISHED_AT=$(date -u +%Y-%m-%dT%H:%M:%SZ) NOTES=$(git log -1 --format='%s (%h)') \
  nako secret run NAKO_UPDATER_KEY_PASSWORD -- nako secret run NAKO_UPDATER_KEY -- bash ../scripts/release/publish-desktop-rune.sh "$platform=$zip"
