#!/usr/bin/env bash
# Installs the newest Blood release and restarts Nako on it. If it doesn't come up, the release before it comes back.
# --check prints the newest version and changes nothing.
set -euo pipefail
umask 077
repo=https://github.com/QuillDev/nako/releases/download/blood-nightly
from=${NAKO_RELEASE_URL:-$repo}
root=${XDG_DATA_HOME:-$HOME/.local/share}/nako/blood
units=${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user
health=${NAKO_HEALTH_URL:-http://127.0.0.1:8797/api/health}
say() { printf 'nako: %s\n' "$*"; }
die() { printf 'nako: %s\n' "$*" >&2; exit 1; }
# GitHub can serve a replaced file from its cache for a while. A new query gets the current one.
get() { curl -fsSL --retry 3 --max-time 300 "$from/$1?t=$(date +%s)"; }
version=$(get VERSION) || die "couldn't read the newest release"
[[ $version =~ ^[0-9A-Za-z.-]+$ ]] || die "the newest release has a bad version"
if [[ ${1:-} == --check ]]; then echo "$version"; exit 0; fi
mkdir -p "$root/releases" "$units"
exec 9>"$root/install.lock"; flock -n 9 || die "another update is running"
dest=$root/releases/$version
if [[ ! -d $dest ]]; then
  stage=$(mktemp -d "$root/releases/.install.XXXXXX"); trap 'rm -rf "$stage"' EXIT
  file=nako-blood-$version.tar.gz
  get "$file" >"$stage/$file"; get SHA256SUMS >"$stage/SHA256SUMS"
  (cd "$stage" && grep -F "  $file" SHA256SUMS | sha256sum -c --quiet -) || die "checksum mismatch"
  mkdir "$stage/app"; tar -xzf "$stage/$file" -C "$stage/app"
  [[ -x $stage/app/nako && $(<"$stage/app/VERSION") == "$version" ]] || die "the release is incomplete"
  mv "$stage/app" "$dest"
fi
old=; [[ -L $root/current ]] && old=$(readlink -f "$root/current")
[[ $old == "$dest" ]] && { say "already on $version"; exit 0; }
use() {
  ln -sfn "$1" "$root/current.new" && mv -T "$root/current.new" "$root/current"
  cp "$1"/scripts/systemd/* "$units/"
  systemctl --user daemon-reload
  # An older release listens by itself, so the front mustn't.
  [[ -f $1/scripts/systemd/nako-front.service ]] || systemctl --user stop nako-front.service 2>/dev/null || true
}
healthy() {
  for _ in {1..60}; do
    systemctl --user -q is-active nako-server.service && curl -fsS --max-time 3 "$health" >/dev/null 2>&1 && return 0
    systemctl --user -q is-failed nako-server.service && return 1
    sleep 1
  done
  return 1
}
running=; systemctl --user -q is-active nako-server.service && running=1
use "$dest"
# The first install only places the files. The switch from the TypeScript starts the service.
if [[ -z $old || -z $running ]]; then say "installed $version"; exit 0; fi
# The sockets stay open meanwhile, and the stop waits for running work.
if systemctl --user restart nako-server.service && healthy; then say "updated ${old##*/} -> $version"
else
  use "$old"; systemctl --user reset-failed nako-server.service || true
  systemctl --user restart nako-server.service || true
  healthy || die "$version didn't start, and neither did ${old##*/}"
  die "$version didn't start; back on ${old##*/}"
fi
ls -1dt "$root"/releases/*/ | sed 's:/$::' | tail -n +4 | while read -r dir; do
  [[ $dir == "$dest" || $dir == "$old" ]] || rm -rf -- "$dir"
done
