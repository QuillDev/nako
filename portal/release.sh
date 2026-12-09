#!/usr/bin/env bash
# Releases the newest origin/main by hand: builds on this machine and publishes the GitHub
# releases the portal hands to installed apps. Nothing builds in CI.
#
#   ./release.sh            android, one patch version up
#   ./release.sh android 1.3.0
#
# It builds a fresh checkout of origin/main in a temporary worktree, so the clone you run it
# from can be on any branch, dirty or not. See android/release.sh for what the build needs.
# Desktop Rune releases are built by CI (.github/workflows/desktop-rune-canary.yml).
# To run the newest copy of this script without checking it out:
#   git fetch origin main && RELEASE_REPO=$PWD bash <(git show origin/main:portal/release.sh)
set -euo pipefail

what=${1:-android}
version=${2:-}
case $what in
  all | android) ;;
  *)
    echo "usage: ./release.sh [android] [x.y.z]" >&2
    exit 1
    ;;
esac

cd "${RELEASE_REPO:-$(dirname "$0")}"
repo=$(gh repo view --json nameWithOwner -q .nameWithOwner)
git fetch -q origin main
tree=$(mktemp -d)
git worktree add -q --detach "$tree" origin/main
trap 'git worktree remove --force "$tree"' EXIT
echo "releasing $(git -C "$tree" log -1 --format='%h %s')"

# One patch version past the highest published version, across every API page.
# Floors continue past the final releases published from archived QuillDev/nako-portal.
next() {
  local last floor
  case $1 in
    android) floor=0.2.21 ;;
    *) floor=0.0.0 ;;
  esac
  last=$(gh api --paginate "repos/$repo/releases?per_page=100" --jq '.[] | select(.draft | not) | .tag_name' |
    sed -nE "s/^$1-v([0-9]+\.[0-9]+\.[0-9]+)$/\1/p" | sort -t. -k1,1n -k2,2n -k3,3n | tail -n1) || return
  local major minor patch
  IFS=. read -r major minor patch <<<"${last:-$floor}"
  echo "$major.$minor.$((10#$patch + 1))"
}

v=${version:-$(next android)}
echo "== android $v"
"$tree/portal/android/release.sh" "$v"
