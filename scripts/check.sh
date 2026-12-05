#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
(cd agent && bun run check)
(cd portal/server && bun run check)
(cd portal/web && bun run check && bun run build)
if [[ -n $(git status --porcelain -- portal/web-dist) ]]; then
  echo 'Portal web build differs from the committed bundle' >&2
  exit 1
fi
