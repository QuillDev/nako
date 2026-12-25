#!/usr/bin/env bash
# Gets Monocypher, which checks an update's signature on Windows. Windows itself has no Ed25519.
set -euo pipefail
cd "$(dirname "$0")"
want=40904ada5c7ee4f7741733e38b69a30a4b0561cbffba5ffe7c2dce16136d540251ec0d9056ff606510d3b5b708fb8a40db7e0870d4a0b2dc17ba2bfb880f8965
[[ -f monocypher.built && $(<monocypher.built) == "$want" ]] && exit 0
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
curl -fsSL --max-time 120 -o "$tmp/m.tar.gz" https://monocypher.org/download/monocypher-4.0.3.tar.gz
echo "$want  $tmp/m.tar.gz" | sha512sum -c --quiet - || { echo "Monocypher isn't the expected release" >&2; exit 1; }
mkdir "$tmp/m"; tar -xzf "$tmp/m.tar.gz" -C "$tmp/m" --strip-components=1
cp "$tmp"/m/src/monocypher.[ch] "$tmp"/m/src/optional/monocypher-ed25519.[ch] .
echo "$want" >monocypher.built
