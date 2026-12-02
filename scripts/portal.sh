#!/usr/bin/env bash
# Starts this release's portal server for <server.json>: the Python server alone, or with
# `"front": true` in server.json, the Bun front before it (portal/server/serve.ts). A front that
# can't start here leaves the Python server running alone, with one line in the log saying why.
# With `"front": "alone"`, Bun runs with no Python process; a front that can't start logs why and
# exits non-zero, since there is nothing to fall back to.
set -uo pipefail
release=$(cd "$(dirname "$0")/.." && pwd)
python=$release/portal/.venv/bin/python
config=$1
alone() {
  echo "portal: the Bun front can't start, so the Python server runs alone: $1" >&2
  exec "$python" "$release/portal/dashboard/serve.py" "$config"
}
# Only the front needs Bun; the service's own PATH stays as it is for everything else.
bunpath=$HOME/.bun/bin:$PATH
bun=$(PATH=$bunpath command -v bun || echo "$HOME/.bun/bin/bun")
# The front setting: "true", "alone", or empty. Read with Bun when it's there, since "alone" may have no Python.
read_front='const f = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).front; console.log(f === true ? "true" : f === "alone" ? "alone" : "")'
front=$("$bun" -e "$read_front" "$config" 2>/dev/null) || front=$("$python" -c 'import json, sys; f = json.load(open(sys.argv[1])).get("front"); print("true" if f is True else "alone" if f == "alone" else "")' "$config")
if [[ $front == alone ]]; then
  export PATH=$bunpath
  why=$("$bun" "$release/portal/server/serve.ts" --check - "$config" 2>&1) || {
    echo "portal: the Bun server can't start, and with \"front\": \"alone\" there is no Python to fall back to: $(printf '%s' "$why" | grep -v '^\s*$' | tail -n1)" >&2
    exit 1
  }
  exec "$bun" "$release/portal/server/serve.ts" - "$config"
fi
if [[ $front == true ]]; then
  export PATH=$bunpath
  why=$("$bun" "$release/portal/server/serve.ts" --check "$python" "$config" 2>&1) || alone "$(printf '%s' "$why" | grep -v '^\s*$' | tail -n1)"
  # Not exec: when the front dies before it listens (exit 3), Python runs alone from here.
  "$bun" "$release/portal/server/serve.ts" "$python" "$config" &
  child=$!
  trap 'kill -TERM "$child" 2>/dev/null; wait "$child"; exit 0' TERM INT
  wait "$child"
  code=$?
  [[ $code == 3 ]] && alone "it exited before it listened (see the lines above)"
  exit "$code"
fi
exec "$python" "$release/portal/dashboard/serve.py" "$config"
