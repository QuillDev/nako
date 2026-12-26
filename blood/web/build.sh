#!/bin/bash
# Builds the browser app into web/dist, ready to be a server's web root.
set -euo pipefail
cd "$(dirname "$0")"
BLOOD=${BLOOD:-$HOME/.blood/toolchains/v0.0.23/blood}
rm -rf dist.next && mkdir -p dist.next/fonts
(cd .. && "$BLOOD" build web --target wasm32-unknown-unknown --emit cdylib -o web/dist.next/nako.wasm)
cp js/* dist.next/
cp ../nako-native/ui/kit/ui/linux/shaders.wgsl.inc dist.next/shaders.wgsl
cp ../desktop/fonts/*.ttf ../desktop/fonts/Inter-LICENSE.txt dist.next/fonts/
cp ../desktop/{nako,antigravity}.png dist.next/
rm -rf dist && mv dist.next dist
