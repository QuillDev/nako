#!/usr/bin/env bash
# Builds, tests and publishes the newest commit on develop, unless it is already out.
# --dry-run stops before publishing.
set -euo pipefail
umask 077
source=${NAKO_BLOOD_SOURCE:-git@github.com:QuillDev/nako.git}
branch=${NAKO_BLOOD_BRANCH:-develop}
state=${NAKO_BLOOD_RELEASE_DIR:-$HOME/.local/share/nako-blood-release}
gh_repo=QuillDev/nako tag=blood-nightly
export PATH=$HOME/.blood/bin:$HOME/.bun/bin:$HOME/.local/bin:$PATH
mkdir -p "$state"
exec 9>"$state/release.lock"; flock -n 9 || exit 0
head=$(git ls-remote --exit-code "$source" "refs/heads/$branch" | cut -f1)
# A commit that failed isn't tried again until the branch moves.
[[ ${1:-} != --dry-run && -f $state/tried && $(<"$state/tried") == "$head" ]] && exit 0
[[ -d $state/repo/.git ]] || git clone -q --no-checkout "$source" "$state/repo"
cd "$state/repo"
git remote set-url origin "$source"
git fetch -q origin "$branch"
git checkout -q --detach --force "$head"
[[ ${1:-} == --dry-run ]] || echo "$head" >"$state/tried"
version=0.4.0-nightly.$(date -u +%Y%m%d%H%M%S).${head:0:7}
echo "building $version"
cd blood
git submodule update --init --checkout -- nako-blood-ui blood-ui-windows
bash sqlite/fetch.sh
blood pkg fetch
blood test
blood build nako_server.main -o "$state/nako"
bash web/build.sh
rm -rf "$state/out"
bash release/package.sh "$state/nako" "$version" "$state/out"
[[ ${1:-} == --dry-run ]] && { echo "built $state/out"; exit 0; }
# The version file goes last, so an installer never reads one whose archive isn't there yet.
for file in "nako-blood-$version.tar.gz" SHA256SUMS VERSION; do gh release upload "$tag" -R "$gh_repo" --clobber "$state/out/$file"; done
gh release edit "$tag" -R "$gh_repo" --title "Nako Blood nightly $version" >/dev/null
gh release view "$tag" -R "$gh_repo" --json assets -q '.assets[].name' | grep '^nako-blood-' | sort | head -n -3 |
  while read -r old; do gh release delete-asset "$tag" "$old" -R "$gh_repo" --yes; done
echo "published $version"
# The Android app goes out after the server, and only when something in it changed.
app=(blood/{android,desktop,nako-blood-ui,blood-ui-windows,media,phone,tls,tray,package.lock,release/android.sh,release/publish-app.sh})
if [[ ! -f $state/app ]] || ! git -C "$state/repo" diff --quiet "$(<"$state/app")" "$head" -- "${app[@]}"; then
  bash release/android.sh "$version"
  echo "$head" >"$state/app"
  echo "published the Android app $version"
fi
# So does the Windows app.
app=(blood/{desktop,nako-blood-ui,blood-ui-windows,media,phone,tls,tray,windows,package.lock,release/windows.sh,release/publish-app.sh})
if [[ ! -f $state/windows ]] || ! git -C "$state/repo" diff --quiet "$(<"$state/windows")" "$head" -- "${app[@]}"; then
  bash release/windows.sh "$version"
  echo "$head" >"$state/windows"
  echo "published the Windows app $version"
fi
