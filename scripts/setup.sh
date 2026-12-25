#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../blood"
git submodule update --init --checkout -- nako-blood-ui blood-ui-windows
blood pkg fetch
bash sqlite/fetch.sh
