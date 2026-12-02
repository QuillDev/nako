#!/usr/bin/env bash
# Starts this release's portal server for <server.json>: the Python server alone, or with
# `"front": true` in server.json, the Bun front before it (portal/server/serve.ts). A front that
# can't start here leaves the Python server running alone, with one line in the log saying why.
set -uo pipefail
release=$(cd "$(dirname "$0")/.." && pwd)
python=$release/portal/.venv/bin/python
config=$1
if "$python" -c 'import json, sys; sys.exit(json.load(open(sys.argv[1])).get("front") is not True)' "$config"; then
  # Only the front needs Bun; the service's own PATH stays as it is for everything else.
  export PATH=$HOME/.bun/bin:$PATH
  bun=$(command -v bun || echo "$HOME/.bun/bin/bun")
  if why=$("$bun" "$release/portal/server/serve.ts" --check "$python" "$config" 2>&1); then
    exec "$bun" "$release/portal/server/serve.ts" "$python" "$config"
  fi
  echo "portal: the Bun front can't start, so the Python server runs alone: $(printf '%s' "$why" | grep -v '^\s*$' | tail -n1)" >&2
fi
exec "$python" "$release/portal/dashboard/serve.py" "$config"
