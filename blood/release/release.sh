#!/usr/bin/env bash
# Builds, tests and publishes the newest commit on develop, unless it is already out.
# --dry-run only builds the server and web bundle, without signing or publishing.
# --stable <version> <notes file> builds main with every app and publishes it once as v<version>.
set -euo pipefail
umask 077
source=${NAKO_BLOOD_SOURCE:-git@github.com:QuillDev/nako.git}
branch=${NAKO_BLOOD_BRANCH:-develop}
state=${NAKO_BLOOD_RELEASE_DIR:-$HOME/.local/share/nako-blood-release}
gh_repo=QuillDev/nako tag=blood-nightly
stable=
if [[ ${1:-} == --stable ]]; then
  stable=${2:?missing version} notes=$(realpath -e "${3:?missing notes file}") branch=main
  [[ $stable =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "bad version $stable" >&2; exit 1; }
fi
export PATH=$HOME/.blood/bin:$HOME/.bun/bin:$HOME/.local/bin:$PATH
# Kept apart from the shared cache, where other checkouts' builds can push this one's out.
export BLOOD_CACHE_DIR=$state/blood-cache
mkdir -p "$state"
exec 9>"$state/release.lock"
if [[ -n $stable ]]; then flock 9; else flock -n 9 || exit 0; fi
head=$(git ls-remote --exit-code "$source" "refs/heads/$branch" | cut -f1)
# A commit that failed isn't tried again until the branch moves.
[[ -z ${1:-} && -f $state/tried && $(<"$state/tried") == "$head" ]] && exit 0
[[ -d $state/repo/.git ]] || git clone -q --no-checkout "$source" "$state/repo"
cd "$state/repo"
git remote set-url origin "$source"
git fetch -q origin "$branch"
git checkout -q --detach --force "$head"
[[ -n ${1:-} ]] || echo "$head" >"$state/tried"
version=${stable:-1.1.0-nightly.$(date -u +%Y%m%d%H%M%S).${head:0:7}}
echo "building $version"
cd blood
git submodule update --init --checkout --recursive -- nako-native
bash sqlite/fetch.sh
blood pkg fetch
blood test

# Only queue apps whose inputs have changed since their last successful upload.
apps=()
if [[ -n $stable ]]; then
  apps=(windows android macos)
elif [[ ${1:-} != --dry-run ]]; then
  shared=(blood/{desktop,nako-native,media,phone,tls,tray,package.lock,release/publish-app.sh})
  if [[ ! -f $state/windows ]] || ! git -C "$state/repo" diff --quiet "$(<"$state/windows")" "$head" -- "${shared[@]}" blood/{windows,release/windows.sh}; then
    apps+=(windows)
  fi
  if [[ ! -f $state/app ]] || ! git -C "$state/repo" diff --quiet "$(<"$state/app")" "$head" -- "${shared[@]}" blood/{android,release/android.sh}; then
    apps+=(android)
  fi
  if [[ ! -f $state/macos ]] || ! git -C "$state/repo" diff --quiet "$(<"$state/macos")" "$head" -- "${shared[@]}" blood/{macos,release/macos.sh}; then
    apps+=(macos)
  fi
fi

# Keep the release lock until every builder has stopped, including on failure.
# Run at most two targets at once with half the slots each so Blood's clang batch
# runner cannot grab every jobserver slot and starve later targets to one thread.
stage=$(mktemp -d); trap 'rm -rf "$stage"' EXIT
slots=$(nproc)
per_target=$((slots > 1 ? slots / 2 : 1))
export BLOOD_JOBSERVER_SLOTS=$slots
failed=0 active=0
run_build() {
  if (( failed )); then return 0; fi
  while (( active >= 2 )); do
    wait -n || failed=1
    active=$((active - 1))
  done
  if (( failed )); then return 0; fi
  BLOOD_JOBS=$per_target "$@" &
  active=$((active + 1))
}
for app in "${apps[@]}"; do
  run_build bash "release/$app.sh" "$version" --stage "$stage"
done
run_build bash web/build.sh
run_build blood build nako_server.main --opt 1 -o "$state/nako"
while (( active > 0 )); do
  wait -n || failed=1
  active=$((active - 1))
done
unset BLOOD_JOBSERVER_SLOTS
if (( failed )); then echo "build failed, nothing published" >&2; exit 1; fi

rm -rf "$state/out"
# Installed apps only follow the nightly lists, so a stable server mustn't tell them to wait for its version.
if [[ -n $stable ]]; then rm -rf release/dist; fi
bash release/package.sh "$state/nako" "$version" "$state/out"
[[ ${1:-} == --dry-run ]] && { echo "built $state/out"; exit 0; }
if [[ -n $stable ]]; then
  gh release create "v$version" -R "$gh_repo" --target "$head" --title "Nako $version" --notes-file "$notes" --latest \
    "$state/out"/* "$stage/nako-$version-blood-"*
  echo "published $version"
  exit 0
fi
# The version file goes last, so an installer never reads one whose archive isn't there yet.
gh release upload "$tag" -R "$gh_repo" --clobber "$state/out/nako-blood-$version.tar.gz" "$state/out/SHA256SUMS"
gh release upload "$tag" -R "$gh_repo" --clobber "$state/out/VERSION"
echo "published $version"

# Publish the staged apps in parallel once their server is available, alongside server cleanup.
pub_pids=()
(
  gh release edit "$tag" -R "$gh_repo" --title "Nako Blood nightly $version" >/dev/null
  gh release view "$tag" -R "$gh_repo" --json assets -q '.assets[].name' | grep '^nako-blood-' | sort | head -n -3 |
    while read -r old; do gh release delete-asset "$tag" "$old" -R "$gh_repo" --yes; done
) &
pub_pids+=("$!")
for app in "${apps[@]}"; do
  (
    bash "release/$app.sh" "$version" --publish "$stage"
    marker=$app
    if [[ $app == android ]]; then marker=app; fi
    echo "$head" >"$state/$marker"
    echo "published the ${app^} app $version"
  ) &
  pub_pids+=("$!")
done
pub_failed=0
for pid in "${pub_pids[@]}"; do wait "$pid" || pub_failed=1; done
if (( pub_failed )); then exit 1; fi
