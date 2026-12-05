#!/usr/bin/env bash
# Starts this release's portal server for <server.json> on Bun (portal/server/serve.ts), whatever
# server.json's `front` says. A portal that can't start logs why and exits non-zero.
set -uo pipefail
release=$(cd "$(dirname "$0")/.." && pwd)
config=$1
export PATH=$HOME/.bun/bin:$PATH
bun=$(command -v bun || echo "$HOME/.bun/bin/bun")
why=$("$bun" "$release/portal/server/serve.ts" --check "$config" 2>&1) || {
  echo "portal: the Bun server can't start: $(printf '%s' "$why" | grep -v '^\s*$' | tail -n1)" >&2
  exit 1
}
exec "$bun" "$release/portal/server/serve.ts" "$config"
