#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
(cd agent && bun run check)
(cd portal/server && bun run check)
(cd portal/web && bun run check && bun run build)
if [[ -n $(git status --porcelain -- portal/dashboard/web) ]]; then
  echo 'Portal web build differs from the committed bundle' >&2
  exit 1
fi
# A locally signed-in gh would make the standalone Portal tests refresh real PRs.
test_home=$(mktemp -d)
trap 'rm -rf "$test_home"' EXIT
(cd portal && .venv/bin/ruff check __init__.py plugin_*.py groups_tools.py mesh_tools.py provider_accounts.py dashboard tests && env -i HOME="$test_home" PATH="$PATH" LANG=C.UTF-8 .venv/bin/python -m pytest -q)
(cd portal/desktop && npm test)
portal/.venv/bin/python scripts/smoke-pair.py
