#!/usr/bin/env bash
# Packs a built server into a release: package.sh <server binary> <version> <output folder>. Publishes nothing.
set -euo pipefail
binary=$(realpath "$1"); version=$2; out=$(realpath -m "$3")
here=$(cd "$(dirname "$0")" && pwd); repo=$(cd "$here/../.." && pwd)
[[ $version =~ ^[0-9A-Za-z.-]+$ ]] || { echo "Bad version $version" >&2; exit 1; }
work=$(mktemp -d); trap 'rm -rf "$work"' EXIT
mkdir -p "$work/app/scripts" "$work/app/extensions" "$out"
install -m755 "$binary" "$work/app/nako"
cp -r "$repo/extensions/nako-passkeys" "$work/app/extensions/"
[[ -f $repo/blood/web/dist/nako.wasm ]] || { echo "Run blood/web/build.sh first" >&2; exit 1; }
cp -r "$repo/blood/web/dist" "$work/app/web"
bash "$repo/blood/listen/build.sh" "$work/app"
cp "$here/install.sh" "$work/app/scripts/"
cp -r "$here/systemd" "$here/systemd-pair" "$work/app/scripts/"
echo "$version" >"$work/app/VERSION"
# Only builds staged for this release will follow it to the download server.
for app in android windows macos; do
  if [[ -f $here/dist/$app && $(<"$here/dist/$app") == "$version" ]]; then echo "$app" >>"$work/app/apps"; fi
done
tar -C "$work/app" -czf "$out/nako-blood-$version.tar.gz" .
(cd "$out" && sha256sum "nako-blood-$version.tar.gz" >SHA256SUMS && echo "$version" >VERSION)
