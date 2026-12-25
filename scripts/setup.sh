#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../blood"
blood pkg fetch
bash sqlite/fetch.sh
