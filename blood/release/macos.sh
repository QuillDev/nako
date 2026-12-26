#!/usr/bin/env bash
# The trusted Apple silicon builder signs and notarizes. The release host alone signs the update feed.
set -euo pipefail
umask 077
version=$1 platform=blood-macos-arm64
[[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+-nightly\.[0-9]+\.[a-f0-9]+$ ]] || exit 1
work=$(realpath -e "${3:?missing staging directory}")
zip=nako-$version-$platform.zip
cd "$(dirname "$0")/.."
export GH_REPO=QuillDev/nako RELEASE_TAG=blood-macos-nightly
case $2 in
  --stage)
    # Send just the checkout (including pinned UI sources), never the release host's environment.
    git ls-files --recurse-submodules -z | tar --null --no-recursion -czf - -T - |
      ssh -T -o BatchMode=yes -o StrictHostKeyChecking=yes -- "${NAKO_MAC_BUILDER:?}" "
        set -eu
        dir=\$(mktemp -d)
        trap 'rm -rf \"\$dir\"' EXIT
        cd \"\$dir\"
        tar xzf -
        blood pkg fetch >&2
        bash macos/build.sh '$version' out --release >&2
        COPYFILE_DISABLE=1 tar -C out -cf - Nako.dmg '$zip'
      " | tar -C "$work" -xf - Nako.dmg "$zip"
    [[ -s $work/$zip && -s $work/Nako.dmg ]]
    mkdir -p release/dist
    echo "$version" >release/dist/macos ;;
  --publish)
    [[ $(<release/dist/macos) == "$version" && -s $work/$zip && -s $work/Nako.dmg ]]
    GH_TOKEN=$(gh auth token) VERSION=$version PUBLISHED_AT=$(date -u +%Y-%m-%dT%H:%M:%SZ) NOTES=$(git log -1 --format='%s (%h)') \
      nako secret run NAKO_UPDATER_KEY_PASSWORD -- nako secret run NAKO_UPDATER_KEY -- bash release/publish-app.sh "$platform=$work/$zip"
    gh release upload "$RELEASE_TAG" -R "$GH_REPO" --clobber "$work/Nako.dmg" ;;
  *) exit 1 ;;
esac
