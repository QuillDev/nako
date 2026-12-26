#!/bin/bash
# Builds the browser app into web/dist, ready to be a server's web root.
set -euo pipefail
cd "$(dirname "$0")"
BLOOD=${BLOOD:-$HOME/.blood/toolchains/v0.0.24/blood}
rm -rf dist.next && mkdir -p dist.next/fonts
(cd .. && BLOOD="$BLOOD" nako-native/scripts/build-wasm.sh web web/dist.next nako.wasm)
cp js/* dist.next/
cp ../desktop/fonts/*.ttf ../desktop/fonts/Inter-LICENSE.txt dist.next/fonts/
cp ../desktop/{nako,antigravity}.png dist.next/
rm -rf dist && mv dist.next dist
