#!/usr/bin/env bash
# Install the immutable Nako server release without changing any running service or data.
set -euo pipefail
umask 077
version=@VERSION@
tag=@TAG@
sha=@SHA@
base=${XDG_DATA_HOME:-$HOME/.local/share}/nako/releases
dest=$base/$version
if [[ -e "$dest" ]]; then echo "Already exists: $dest (not replacing it)" >&2; exit 1; fi
for tool in bun uv curl tar sha256sum; do command -v "$tool" >/dev/null || { echo "Install $tool first" >&2; exit 1; }; done
mkdir -p "$base"
stage=$(mktemp -d "$base/.install.XXXXXXXX")
cleanup() { rm -rf -- "$stage"; }
trap cleanup EXIT
archive="$stage/release.tar.gz"
if [[ $# -eq 0 ]]; then
  curl --proto '=https' -fsSL --retry 3 "https://github.com/QuillDev/nako/releases/download/$tag/nako-$version.tar.gz" -o "$archive"
elif [[ $# -eq 1 ]]; then cp -- "$1" "$archive"
else echo 'Usage: bash install.sh [verified-release-archive]' >&2; exit 1; fi
printf '%s  %s\n' "$sha" "$archive" | sha256sum -c -
mkdir "$stage/app"
tar -xzf "$archive" -C "$stage/app"
(cd "$stage/app/agent" && bun install --frozen-lockfile --production)
# Build the venv at its final path: console entry points contain absolute paths.
mkdir "$dest"
trap 'rm -rf -- "$dest" "$stage"' EXIT
cp -a "$stage/app/." "$dest/"
uv venv --python 3.14 "$dest/portal/.venv"
uv pip install --python "$dest/portal/.venv/bin/python" 'aiohttp==3.14.5' 'cryptography==50.0.2'
printf '%s\n' "$version" >"$dest/VERSION"
trap cleanup EXIT
printf 'Installed Nako %s in %s\n' "$version" "$dest"
