#!/usr/bin/env bash
# Installs the newest Blood release and restarts Nako on it. If it doesn't come up, the release before it comes back.
# On a machine without Nako it also writes the settings, starts Nako and prints the link to sign in with.
# --check prints the newest version and changes nothing.
# Once $root/slots exists, an update starts the new server beside the old one, which hands over and stops by itself.
set -euo pipefail
umask 077
repo=https://github.com/QuillDev/nako/releases/download/blood-nightly
from=${NAKO_RELEASE_URL:-$repo}
root=${XDG_DATA_HOME:-$HOME/.local/share}/nako/blood
units=${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user
settings=${XDG_CONFIG_HOME:-$HOME/.config}/nako/server.env
home=$HOME/.nako-bun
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
# An older Nako's data is left for its owner to switch over.
first=; [[ -e $settings || -e $home || -e $HOME/.nako/nako-portal || -e $root/slots ]] || first=1
stage=
download() {
  dest=$root/releases/$version
  [[ $old == "$dest" && -z $first ]] && { say "already on $version"; exit 0; }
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
# Each new process reserves its own two loopback listeners. Older installs used fixed ports.
slot_ports() {
  case $1 in
    a) echo '8771 8772';;
    b) echo '8773 8774';;
    *) cat "$servers/slot-$1" 2>/dev/null || true;;
  esac
}
fill_slot() {
  ln -sfn "$2" "$root/slots/$1.new" && mv -T "$root/slots/$1.new" "$root/slots/$1"
  printf 'NAKO_SHARED_HOME=1\nNAKO_BLOOD_SLOT=%s\n' "$1" >"$root/slots/$1.env"
  rm -f -- "$servers/slot-$1"
}
is_on() { systemctl --user -q is-active "nako-server@$1.service"; }
serving() { cat "$servers/serving" 2>/dev/null || true; }
serves() {
  local ports
  ports=$(slot_ports "$1")
  [[ -n $ports && $ports == "$(serving)" ]]
}
update_rolling() {
  local new=1 was= i sick=0 slot link state db
  db=$(sed -n 's/^NAKO_BLOOD_DB=//p' "${XDG_CONFIG_HOME:-$HOME/.config}/nako/server.env" | tail -1 | tr -d "\"'")
  [[ -n $db ]] || die "can't locate the serving server"
  local servers older=0 retired=()
  servers="$(dirname "$db")/servers"
  # Never recycle an instance that is running, starting, or still shutting down.
  for link in "$root"/slots/*; do
    [[ -L $link ]] || continue
    slot=${link##*/}
    [[ $slot =~ ^([ab]|[1-9][0-9]*)$ ]] || continue
    state=$(systemctl --user show --property=ActiveState --value "nako-server@$slot.service")
    case $state in
      inactive|failed) retired+=("$link" "$link.env" "$servers/slot-$slot");;
      active) if serves "$slot"; then was=$slot; else older=$((older + 1)); fi;;
      *) older=$((older + 1));;
    esac
  done
  [[ -n $was ]] || die "can't identify the active release; nothing changed"
  # Each older server keeps its memory until its work is done. release.blood has the same number.
  (( older < 3 )) || die "$older older servers are still finishing their work; update once one is done"
  if (( ${#retired[@]} )); then rm -f -- "${retired[@]}"; fi
  while [[ -L $root/slots/$new ]]; do ((new+=1)); done
  fill_slot "$new" "$dest"
  if [[ -d $dest/scripts/systemd-pair ]]; then cp "$dest"/scripts/systemd-pair/* "$units/"; systemctl --user daemon-reload; fi
  systemctl --user reset-failed "nako-server@$new.service" 2>/dev/null || true
  systemctl --user start "nako-server@$new.service" || true
  # The new server takes new traffic as soon as it answers.
  for ((i = 0; i < 2400; i++)); do
    is_on "$new" || break
    if serves "$new" && curl -fsS --max-time 3 "$health" >/dev/null 2>&1; then
      systemctl --user disable "nako-server@$was.service" 2>/dev/null || true
      systemctl --user enable "nako-server@$new.service"
      ln -sfn "$dest" "$root/current.new" && mv -T "$root/current.new" "$root/current"
      say "updated ${old##*/} -> $version"; return
    fi
    # It took over but doesn't answer, so the old one gets the work back.
    if serves "$new" && ((++sick > 60)); then break; fi
    sleep 1
  done
  systemctl --user stop "nako-server@$new.service" || true
  is_on "$was" || systemctl --user start "nako-server@$was.service" || true
  die "$version didn't take over; still on ${old##*/}"
}
prune() {
  local slot kept=()
  for slot in "$root"/slots/*; do
    if [[ -L $slot ]]; then kept+=("$(readlink -f "$slot")"); fi
  done
  ls -1dt "$root"/releases/*/ | sed 's:/$::' | tail -n +4 | while read -r dir; do
    [[ $dir == "$dest" || $dir == "$old" ]] && continue
    for slot in "${kept[@]}"; do [[ $dir != "$slot" ]] || continue 2; done
    rm -rf -- "$dir"
  done
}
set_up() {
  mkdir -p "$(dirname "$settings")" "$home"
  cat >"$settings" <<END
NAKO_BLOOD_DB=$home/state.db
NAKO_BLOOD_PORT=8797
NAKO_BLOOD_LOCAL_PORT=8798
NAKO_BLOOD_TOKEN=$(od -An -tx1 -N32 /dev/urandom | tr -d ' \n')
NAKO_BLOOD_ORIGIN=http://localhost:8797
NAKO_BLOOD_HTTPS=1
NAKO_BLOOD_BACKGROUND=1
NAKO_BLOOD_CRON=1
END
  use "$dest"
  systemctl --user reset-failed nako-front.service nako-server.service 2>/dev/null || true
  systemctl --user enable -q --now nako-server.socket nako-server.service && healthy ||
    die "$version didn't start. See why with: journalctl --user -u nako-server"
  say "installed $version and started it"
  # Without this, Nako stops when its user logs out and waits for a login after a reboot.
  loginctl --no-ask-password enable-linger 2>/dev/null ||
    say "to keep Nako running after you log out, run: sudo loginctl enable-linger $(id -un)"
  if [[ -n ${SSH_CONNECTION:-} ]]; then
    say "to open it from your own computer, run this there first: ssh -L 8797:localhost:8797 $(id -un)@<this machine>"
  fi
  say "open this link to make your passkey and sign in (it works once, for an hour):"
  cat "$home/setup-link-blood"
}
if [[ -n $first ]]; then set_up; exit 0; fi
if [[ -d $root/slots ]]; then update_rolling; prune; exit 0; fi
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
