#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../blood"
git submodule update --init --checkout --recursive -- nako-native
blood pkg fetch
bash sqlite/fetch.sh
