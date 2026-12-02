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
for tool in bun uv curl tar; do command -v "$tool" >/dev/null || { echo "Install $tool first" >&2; exit 1; }; done
mkdir -p "$base"
stage=$(mktemp -d "$base/.install.XXXXXXXX")
cleanup() { rm -rf -- "$stage"; }
trap cleanup EXIT
archive="$stage/release.tar.gz"
if [[ $# -eq 0 ]]; then
  curl --proto '=https' -fsSL --retry 3 "https://github.com/QuillDev/nako/releases/download/$tag/nako-$version.tar.gz" -o "$archive"
elif [[ $# -eq 1 ]]; then cp -- "$1" "$archive"
else echo 'Usage: bash install.sh [verified-release-archive]' >&2; exit 1; fi
actual=$( (sha256sum "$archive" 2>/dev/null || shasum -a 256 "$archive") | cut -d' ' -f1)
[[ $actual == "$sha" ]] || { echo "Checksum mismatch for $archive" >&2; exit 1; }
mkdir "$stage/app"
tar -xzf "$archive" -C "$stage/app"
(cd "$stage/app/agent" && bun install --frozen-lockfile --production)
(cd "$stage/app/portal/server" && bun install --frozen-lockfile --production)
# Build the venv at its final path: console entry points contain absolute paths.
mkdir "$dest"
trap 'rm -rf -- "$dest" "$stage"' EXIT
cp -a "$stage/app/." "$dest/"
uv venv --python 3.14 "$dest/portal/.venv"
uv pip install --python "$dest/portal/.venv/bin/python" -r "$dest/scripts/release/portal-requirements.txt"
printf '%s\n' "$version" >"$dest/VERSION"
trap cleanup EXIT
printf 'Installed Nako %s in %s\n' "$version" "$dest"
