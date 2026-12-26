#!/usr/bin/env bash
# Builds, signs and publishes the Windows app as <version>. Installed apps update themselves from here.
# People install with Nako-Setup.exe. --dry-run <folder> leaves both files there instead.
set -euo pipefail
umask 077
version=$1 platform=blood-windows-x64
export GH_REPO=QuillDev/nako RELEASE_TAG=blood-windows-nightly
cd "$(dirname "$0")/.."
# The nightly builds in a fresh staging directory and publishes that same file later.
case ${2:-} in
  --stage|--publish) work=$(realpath -e "${3:?missing staging directory}") ;;
  ''|--dry-run) work=$(mktemp -d); trap 'rm -rf "$work"' EXIT ;;
  *) echo "unexpected option: $2" >&2; exit 1 ;;
esac
# The app checks this name, which is part of what gets signed.
zip=$work/nako-$version-$platform.zip setup=$work/Nako-Setup.exe
if [[ ${2:-} != --publish ]]; then
  bash windows/build.sh "$version" "$work/Nako.exe"
  (cd "$work" && zip -q "$zip" Nako.exe)
  makensis -V2 -DPROGRAM="$work/Nako.exe" -DOUT="$setup" windows/installer.nsi
  if [[ ${2:-} == --stage ]]; then
    mkdir -p release/dist
    echo "$version" >release/dist/windows
    exit 0
  fi
  if [[ ${2:-} == --dry-run ]]; then cp "$zip" "$setup" "$3/"; echo "built $3/$(basename "$zip")"; exit 0; fi
fi
[[ -s $zip && -s $setup ]] || { echo "missing build in $work" >&2; exit 1; }
gh release view "$RELEASE_TAG" -R "$GH_REPO" >/dev/null 2>&1 || gh release create "$RELEASE_TAG" -R "$GH_REPO" --prerelease --latest=false --title "Nako Blood for Windows" --notes ""
GH_TOKEN=$(gh auth token) VERSION=$version PUBLISHED_AT=$(date -u +%Y-%m-%dT%H:%M:%SZ) NOTES=$(git log -1 --format='%s (%h)') \
  nako secret run NAKO_UPDATER_KEY_PASSWORD -- nako secret run NAKO_UPDATER_KEY -- bash release/publish-app.sh "$platform=$zip"
gh release upload "$RELEASE_TAG" -R "$GH_REPO" --clobber "$setup"
