#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
(cd agent && bun install --frozen-lockfile)
(cd portal/server && bun install --frozen-lockfile)
(cd portal/web && bun install --frozen-lockfile)
(cd portal/desktop && npm ci --ignore-scripts)
uv venv --allow-existing --python 3.14 portal/.venv
uv pip install --python portal/.venv/bin/python 'aiohttp>=3.12,<4' cryptography pytest pytest-asyncio pytest-xdist ruff
