#!/usr/bin/env bash
# Installs the newest Blood release and restarts Nako on it. If it doesn't come up, the release before it comes back.
# --check prints the newest version and changes nothing.
# Once $root/slots exists, an update starts the new server beside the old one, which hands over and stops by itself.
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
latest() {
  local found
  found=$(get VERSION) || die "couldn't read the newest release"
  [[ $found =~ ^[0-9A-Za-z.-]+$ ]] || die "the newest release has a bad version"
  echo "$found"
}
version=$(latest)
if [[ ${1:-} == --check ]]; then echo "$version"; exit 0; fi
mkdir -p "$root/releases" "$units"
exec 9>"$root/install.lock"; flock -n 9 || die "another update is running"
old=; [[ -L $root/current ]] && old=$(readlink -f "$root/current")
stage=
download() {
  dest=$root/releases/$version
  [[ $old == "$dest" ]] && { say "already on $version"; exit 0; }
  [[ -d $dest ]] && return 0
  if [[ -z ${stage:-} ]]; then stage=$(mktemp -d "$root/releases/.install.XXXXXX"); trap 'rm -rf "$stage"' EXIT; fi
  file=nako-blood-$version.tar.gz
  get "$file" >"$stage/$file"; get SHA256SUMS >"$stage/SHA256SUMS"
  (cd "$stage" && grep -F "  $file" SHA256SUMS | sha256sum -c --quiet -) || die "checksum mismatch"
  mkdir "$stage/app"; tar -xzf "$stage/$file" -C "$stage/app"
  [[ -x $stage/app/nako && $(<"$stage/app/VERSION") == "$version" ]] || die "the release is incomplete"
  mv "$stage/app" "$dest"
}
download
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
# The two slots' own ports. Everyone else uses the proxy's.
slot_ports() { [[ $1 == a ]] && echo "8771 8772" || echo "8773 8774"; }
fill_slot() {
  local ports; ports=($(slot_ports "$1"))
  ln -sfn "$2" "$root/slots/$1.new" && mv -T "$root/slots/$1.new" "$root/slots/$1"
  printf 'NAKO_SHARED_HOME=1\nNAKO_BLOOD_SERVE_PORT=%s\nNAKO_BLOOD_SERVE_LOCAL_PORT=%s\n' "${ports[@]}" >"$root/slots/$1.env"
}
is_on() { systemctl --user -q is-active "nako-server@$1.service"; }
# The file the server that has the home's work writes its ports to.
serving() { local db; db=$(sed -n 's/^NAKO_BLOOD_DB=//p' "${XDG_CONFIG_HOME:-$HOME/.config}/nako/server.env" | tail -1 | tr -d "\"'"); cat "$(dirname "$db")/servers/serving" 2>/dev/null || true; }
update_pair() {
  local new=a was=b i sick=0
  # The last update's old server may still have work, such as a command a chat left running. It saves its turns when stopped.
  if is_on a && is_on b; then
    if [[ $(serving) == "$(slot_ports a)" ]]; then was=b; else was=a; fi
    systemctl --user stop "nako-server@$was.service"
    # A newer build may have landed while the old server finished its tools. Check once, not in a loop.
    local next
    if next=$(latest) && [[ $next != "$version" ]]; then version=$next; download; fi
  fi
  if is_on a; then new=b was=a; elif is_on b; then new=a was=b; else die "no server is running, so there is nothing to update beside"; fi
  fill_slot "$new" "$dest"
  if [[ -d $dest/scripts/systemd-pair ]]; then cp "$dest"/scripts/systemd-pair/* "$units/"; systemctl --user daemon-reload; fi
  systemctl --user reset-failed "nako-server@$new.service" 2>/dev/null || true
  systemctl --user start "nako-server@$new.service" || true
  # The new server takes new traffic as soon as it answers.
  for ((i = 0; i < 2400; i++)); do
    is_on "$new" || break
    if [[ $(serving) == "$(slot_ports "$new")" ]] && curl -fsS --max-time 3 "$health" >/dev/null 2>&1; then
      systemctl --user disable "nako-server@$was.service" 2>/dev/null || true
      systemctl --user enable "nako-server@$new.service"
      ln -sfn "$dest" "$root/current.new" && mv -T "$root/current.new" "$root/current"
      say "updated ${old##*/} -> $version"; return
    fi
    # It took over but doesn't answer, so the old one gets the work back.
    if [[ $(serving) == "$(slot_ports "$new")" ]] && ((++sick > 60)); then break; fi
    sleep 1
  done
  systemctl --user stop "nako-server@$new.service" || true
  is_on "$was" || systemctl --user start "nako-server@$was.service" || true
  die "$version didn't take over; still on ${old##*/}"
}
prune() {
  ls -1dt "$root"/releases/*/ | sed 's:/$::' | tail -n +4 | while read -r dir; do
    [[ $dir == "$dest" || $dir == "$old" || $dir == "$(readlink -f "$root/slots/a")" || $dir == "$(readlink -f "$root/slots/b")" ]] || rm -rf -- "$dir"
  done
}
if [[ -d $root/slots ]]; then update_pair; prune; exit 0; fi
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
prune
