#!/usr/bin/env bash
# Builds, signs and publishes the Mac app as <version>. Installed apps update themselves from here.
# People install from Nako-Mac.zip. It is signed with our Developer ID and notarized by Apple.
set -euo pipefail
umask 077
version=$1 platform=blood-macos-arm64
export GH_REPO=QuillDev/nako RELEASE_TAG=blood-macos-nightly
cd "$(dirname "$0")/.."
work=$(realpath -e "${3:?missing staging directory}")
# The app checks this name, which is part of what gets signed.
zip=$work/nako-$version-$platform.zip
case $2 in
  --sign)
    # Runs under `nako secret run`, so only this step sees the Apple key.
    keys=$(mktemp -d); trap 'rm -rf "$keys"' EXIT
    printf '%s\n' "$NAKO_MACOS_DEVELOPER_ID_KEY" >"$keys/key.pem"
    printf '%s\n' "$NAKO_MACOS_DEVELOPER_ID_CERT" >"$keys/cert.pem"
    rcodesign sign --pem-file "$keys/key.pem" --pem-file "$keys/cert.pem" --code-signature-flags runtime --entitlements-xml-file macos/entitlements.plist "$work/Nako.app" ;;
  --notarize)
    # Waits for Apple's answer and puts its ticket in the app, so the first open works offline too.
    keys=$(mktemp -d); trap 'rm -rf "$keys"' EXIT
    printf '%s\n' "$NAKO_MACOS_NOTARY_API_KEY" >"$keys/api.json"
    rcodesign notary-submit --api-key-file "$keys/api.json" --max-wait-seconds 1200 --staple "$work/Nako.app"
    chmod -R a+rX "$work/Nako.app" ;;
  --stage)
    bash macos/build.sh "$version" "$work"
    nako secret run NAKO_MACOS_DEVELOPER_ID_CERT -- nako secret run NAKO_MACOS_DEVELOPER_ID_KEY -- bash release/macos.sh "$version" --sign "$work"
    nako secret run NAKO_MACOS_NOTARY_API_KEY -- bash release/macos.sh "$version" --notarize "$work"
    (cd "$work" && zip -qry "$zip" Nako.app)
    mkdir -p release/dist
    echo "$version" >release/dist/macos ;;
  --publish)
    [[ -s $zip ]] || { echo "missing build: $zip" >&2; exit 1; }
    gh release view "$RELEASE_TAG" -R "$GH_REPO" >/dev/null 2>&1 || gh release create "$RELEASE_TAG" -R "$GH_REPO" --prerelease --latest=false --title "Nako Blood for Mac" --notes ""
    GH_TOKEN=$(gh auth token) VERSION=$version PUBLISHED_AT=$(date -u +%Y-%m-%dT%H:%M:%SZ) NOTES=$(git log -1 --format='%s (%h)') \
      nako secret run NAKO_UPDATER_KEY_PASSWORD -- nako secret run NAKO_UPDATER_KEY -- bash release/publish-app.sh "$platform=$zip"
    cp "$zip" "$work/Nako-Mac.zip"
    gh release upload "$RELEASE_TAG" -R "$GH_REPO" --clobber "$work/Nako-Mac.zip" ;;
  *) echo "unexpected option: $2" >&2; exit 1 ;;
esac
