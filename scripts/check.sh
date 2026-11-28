#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
(cd agent && bun run check)
(cd portal/web && bun run check && bun run build)
if [[ -n $(git status --porcelain -- portal/dashboard/web) ]]; then
  echo 'Portal web build differs from the committed bundle' >&2
  exit 1
fi
(cd portal && .venv/bin/ruff check __init__.py plugin_*.py groups_tools.py mesh_tools.py provider_accounts.py dashboard tests && .venv/bin/python -m pytest -q)
(cd portal/desktop && npm test)
portal/.venv/bin/python scripts/smoke-pair.py
