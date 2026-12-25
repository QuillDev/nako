#!/usr/bin/env bash
# Builds, signs and publishes the Android app as <version>. Installed apps update themselves from here.
set -euo pipefail
umask 077
version=$1 platform=blood-android-arm64
export GH_REPO=QuillDev/nako RELEASE_TAG=blood-android-nightly
cd "$(dirname "$0")/.."
work=$(mktemp -d); trap 'rm -rf "$work"' EXIT
VERSION=$version nako secret run NAKO_RUNE_ANDROID_KEYSTORE_PASSWORD -- nako secret run NAKO_RUNE_ANDROID_KEYSTORE -- bash android/build.sh
# The app checks this name, which is part of what gets signed.
apk=$work/nako-$version-$platform.apk
cp android/dist/nako-blood.apk "$apk"
gh release view "$RELEASE_TAG" -R "$GH_REPO" >/dev/null 2>&1 || gh release create "$RELEASE_TAG" -R "$GH_REPO" --prerelease --latest=false --title "Nako Blood for Android" --notes ""
GH_TOKEN=$(gh auth token) VERSION=$version PUBLISHED_AT=$(date -u +%Y-%m-%dT%H:%M:%SZ) NOTES=$(git log -1 --format='%s (%h)') \
  nako secret run NAKO_UPDATER_KEY_PASSWORD -- nako secret run NAKO_UPDATER_KEY -- bash ../scripts/release/publish-desktop-rune.sh "$platform=$apk"
