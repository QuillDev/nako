#!/usr/bin/env bash
# Signs one or more platform zip artifacts with the Nako updater minisign key,
# uploads them to a GitHub release, atomically merges them into `latest.json`,
# and prunes older versioned zips (keeping the newest 2 per platform so active
# downloads never 404).
#
# Required env:
#   GH_TOKEN, GH_REPO, RELEASE_TAG, VERSION, PUBLISHED_AT, NOTES, IS_PRERELEASE,
#   NAKO_UPDATER_KEY, NAKO_UPDATER_KEY_PASSWORD
# Optional env:
#   STABLE_LATEST_TAG   also update this rolling release's latest.json pointing at RELEASE_TAG assets
#
# Args:
#   <platform>=<zip_path> ...   e.g. linux-x64=dist/nako-desktop-rune-0.1.0-linux-x64.zip
set -euo pipefail

if [ "$#" -lt 1 ]; then
  echo "usage: $0 <platform>=<zip_path>..." >&2
  exit 1
fi

: "${GH_TOKEN:?GH_TOKEN required}"
: "${GH_REPO:?GH_REPO required}"
: "${RELEASE_TAG:?RELEASE_TAG required}"
: "${VERSION:?VERSION required}"
: "${PUBLISHED_AT:?PUBLISHED_AT required}"
: "${NOTES:=}"
: "${IS_PRERELEASE:=true}"
: "${NAKO_UPDATER_KEY:?NAKO_UPDATER_KEY required}"
: "${NAKO_UPDATER_KEY_PASSWORD:?NAKO_UPDATER_KEY_PASSWORD required}"

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

key_file="$work/updater.key"
printf '%s' "$NAKO_UPDATER_KEY" | base64 -d > "$key_file"
chmod 600 "$key_file"

ensure_release() {
  local tag=$1
  local title=$2
  local prerelease=$3
  if gh release view "$tag" -R "$GH_REPO" >/dev/null 2>&1; then
    return 0
  fi
  local flags=(--title "$title" --notes "$NOTES" --latest=false)
  if [ "$prerelease" = "true" ]; then
    flags+=(--prerelease)
  fi
  if [ -n "${GITHUB_SHA:-}" ]; then
    flags+=(--target "$GITHUB_SHA")
  fi
  gh release create "$tag" -R "$GH_REPO" "${flags[@]}"
}

if [ "$IS_PRERELEASE" = "true" ]; then
  release_title="Desktop Rune Canary"
else
  release_title="Desktop Rune $VERSION"
fi

ensure_release "$RELEASE_TAG" "$release_title" "$IS_PRERELEASE"

manifest="$work/latest.json"
if gh release download "$RELEASE_TAG" -R "$GH_REPO" -p "latest.json" -O "$manifest" 2>/dev/null; then
  jq -e '.platforms | type == "object"' "$manifest" >/dev/null 2>&1 || printf '{"version":"","platforms":{}}\n' > "$manifest"
else
  printf '{"version":"","platforms":{}}\n' > "$manifest"
fi

updated_platforms=()
upload_files=()

for spec in "$@"; do
  platform=${spec%%=*}
  zip_path=${spec#*=}
  if [ -z "$platform" ] || [ -z "$zip_path" ] || [ ! -f "$zip_path" ]; then
    echo "invalid artifact spec: $spec" >&2
    exit 1
  fi

  asset_name=$(basename "$zip_path")
  sig_file="$work/$asset_name.minisig"
  trusted_comment=$(printf 'timestamp:%s\tfile:%s\tversion:%s' "$(date -u +%s)" "$asset_name" "$VERSION")
  printf '%s\n' "$NAKO_UPDATER_KEY_PASSWORD" | minisign -Sm "$zip_path" -s "$key_file" -x "$sig_file" -t "$trusted_comment" >/dev/null
  sig_b64=$(base64 -w0 "$sig_file")
  sha=$(sha256sum "$zip_path" | cut -d' ' -f1)
  size=$(stat -c %s "$zip_path")
  url="https://github.com/$GH_REPO/releases/download/$RELEASE_TAG/$asset_name"
  upload_files+=("$zip_path")

  tmp_manifest="$work/latest.next.json"
  jq \
    --arg ver "$VERSION" \
    --arg pub "$PUBLISHED_AT" \
    --arg notes "$NOTES" \
    --arg plat "$platform" \
    --arg url "$url" \
    --arg sig "$sig_b64" \
    --arg sha "$sha" \
    --argjson size "$size" \
    '.version = $ver
     | .published_at = $pub
     | .notes = $notes
     | .platforms[$plat] = {
         version: $ver,
         url: $url,
         signature: $sig,
         sha256: $sha,
         size: $size,
         notes: $notes
       }' "$manifest" > "$tmp_manifest"
  mv "$tmp_manifest" "$manifest"
  updated_platforms+=("$platform")
done

# Upload all versioned archives BEFORE publishing latest.json so clients never see a broken URL.
gh release upload "$RELEASE_TAG" -R "$GH_REPO" "${upload_files[@]}" --clobber

# Atomic manifest cutover + refresh release notes.
gh release upload "$RELEASE_TAG" -R "$GH_REPO" "$manifest" --clobber
gh release edit "$RELEASE_TAG" -R "$GH_REPO" --notes "$NOTES" >/dev/null

# For stable tags, mirror the manifest into the rolling stable pointer release too.
if [ -n "${STABLE_LATEST_TAG:-}" ] && [ "$STABLE_LATEST_TAG" != "$RELEASE_TAG" ]; then
  ensure_release "$STABLE_LATEST_TAG" "Desktop Rune Latest" "false"
  stable_manifest="$work/stable-latest.json"
  if gh release download "$STABLE_LATEST_TAG" -R "$GH_REPO" -p "latest.json" -O "$stable_manifest" 2>/dev/null; then
    jq -e '.platforms | type == "object"' "$stable_manifest" >/dev/null 2>&1 || printf '{"version":"","platforms":{}}\n' > "$stable_manifest"
  else
    printf '{"version":"","platforms":{}}\n' > "$stable_manifest"
  fi
  mkdir -p "$work/stable"
  jq -s '.[0] * .[1] * { platforms: ((.[0].platforms // {}) * (.[1].platforms // {})) }' \
    "$stable_manifest" "$manifest" > "$work/stable/latest.json"
  gh release upload "$STABLE_LATEST_TAG" -R "$GH_REPO" "$work/stable/latest.json" --clobber
fi

# For rolling canary releases, keep the newest 2 versioned zips per updated platform.
if [ "$IS_PRERELEASE" = "true" ]; then
  assets_json=$(gh release view "$RELEASE_TAG" -R "$GH_REPO" --json assets)
  for plat in "${updated_platforms[@]}"; do
    mapfile -t stale < <(
      printf '%s' "$assets_json" | jq -r --arg suffix "-${plat}.zip" '
        [.assets[] | select(.name | endswith($suffix))]
        | sort_by(.updatedAt) | reverse
        | .[2:] | .[].name
      '
    )
    for old_name in "${stale[@]}"; do
      [ -n "$old_name" ] || continue
      gh release delete-asset "$RELEASE_TAG" "$old_name" -R "$GH_REPO" --yes || true
    done
  done
fi
