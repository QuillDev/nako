#!/usr/bin/env bash
# Installs or updates Nako from a published release. Running it again updates in place.
#   curl -fsSL https://nako.bot/install.sh | bash                  stable
#   curl -fsSL https://nako.bot/install.sh | bash -s -- --nightly  nightly (every merge to develop)
set -euo pipefail

# The channel comes from the flag, then NAKO_CHANNEL, then the one this machine was installed with.
config=${XDG_CONFIG_HOME:-$HOME/.config}
env_file=$config/nako/gateway.env
channel=${NAKO_CHANNEL:-}
[[ -z $channel && -f $env_file ]] && channel=$(sed -n 's/^NAKO_CHANNEL=//p' "$env_file")
channel=${channel:-stable}
for arg in "$@"; do
  case $arg in
    --nightly) channel=nightly ;;
    --stable) channel=stable ;;
    *) echo "usage: install.sh [--stable|--nightly]" >&2; exit 1 ;;
  esac
done

say() { printf 'nako: %s\n' "$*"; }
die() { printf 'nako: %s\n' "$*" >&2; exit 1; }

repo=https://github.com/QuillDev/nako/releases
case $channel in
  nightly) url=$repo/download/nightly/install.sh ;;
  stable) url=$repo/latest/download/install.sh ;;
  *) die "unknown channel $channel (use stable or nightly)" ;;
esac

for tool in curl tar uv; do command -v "$tool" >/dev/null || die "$tool is required. install it and try again."; done
if ! command -v bun >/dev/null; then
  if [[ ! -x $HOME/.bun/bin/bun ]]; then
    say "installing bun..."
    curl -fsSL https://bun.sh/install | bash
  fi
  PATH=$HOME/.bun/bin:$PATH
fi
bun=$(command -v bun)

root=${XDG_DATA_HOME:-$HOME/.local/share}/nako
installer=$(mktemp)
trap 'rm -f "$installer"' EXIT
curl --proto '=https' -fsSL --retry 3 "$url" -o "$installer"
version=$(sed -n 's/^version=//p' "$installer")
[[ -n $version ]] || die "couldn't read the $channel release"
dest=$root/releases/$version
if [[ -d $dest ]]; then
  say "$version ($channel) is already installed"
else
  say "installing $version ($channel)..."
  bash "$installer" >/dev/null
fi

# The CLI. An unrelated `nako` already at this path is left alone.
bin_dir=${NAKO_BIN_DIR:-$HOME/.local/bin}
shim=$bin_dir/nako
mkdir -p "$bin_dir"
if [[ ! -e $shim ]] || grep -q '# nako release shim' "$shim"; then
  printf '#!/usr/bin/env bash\n# nako release shim\nexec "%s" "%s/current/agent/bin/nako-bun.ts" "$@"\n' "$bun" "$root" >"$shim"
  chmod +x "$shim"
else
  say "left the existing $shim alone"
fi

mkdir -p "$config/nako"
{ grep -v '^NAKO_CHANNEL=' "$env_file" 2>/dev/null || true; echo "NAKO_CHANNEL=$channel"; } >"$env_file.new"
mv "$env_file.new" "$env_file"

old=
[[ -L $root/current ]] && old=$(readlink -f "$root/current")
ln -sfn "$dest" "$root/current"
[[ -e $root/supervisor ]] || ln -sfn "$dest" "$root/supervisor"

portal_config=$HOME/.nako/nako-portal/server.json
portal_changed() { [[ ! -d $old/portal ]] || ! diff -rq -x .venv -x __pycache__ "$old/portal" "$dest/portal" >/dev/null; }
refused() {
  ln -sfn "$old" "$root/current"
  die "$version refused the handoff; still on ${old##*/}"
}

# Services: the supervisor stays up while each release's gateway hands off to the next.
case $(uname -s) in
  Linux)
    systemctl --user show-environment >/dev/null 2>&1 || { say "installed. run 'nako serve' to start it; rerun this script to update."; exit 0; }
    units=$config/systemd/user
    mkdir -p "$units"
    for unit in nako-bun-supervisor.service nako-bun.service nako-portal.service nako-update.service nako-update.timer; do
      cp "$dest/scripts/systemd/$unit" "$units/$unit"
    done
    systemctl --user daemon-reload
    portal=()
    [[ -f $portal_config ]] && portal=(nako-portal.service)
    systemctl --user enable -q nako-bun-supervisor.service nako-bun.service nako-update.timer "${portal[@]}"
    systemctl --user start nako-update.timer
    if [[ -z $old ]]; then
      systemctl --user start nako-bun-supervisor.service nako-bun.service "${portal[@]}"
    elif [[ $old != "$dest" ]]; then
      systemctl --user restart nako-bun.service || refused
      portal_changed && systemctl --user try-restart nako-portal.service
    fi
    ;;
  Darwin)
    agents=$HOME/Library/LaunchAgents
    domain=gui/$(id -u)
    mkdir -p "$agents" "$HOME/Library/Logs/nako"
    jobs=(bot.nako.supervisor bot.nako.update)
    [[ -f $portal_config ]] && jobs+=(bot.nako.portal)
    for job in "${jobs[@]}"; do
      plist=$agents/$job.plist
      sed -e "s|@HOME@|$HOME|g" -e "s|@BUN@|$bun|g" "$dest/scripts/launchd/$job.plist" >"$plist.new"
      if ! cmp -s "$plist.new" "$plist"; then
        mv "$plist.new" "$plist"
        launchctl bootout "$domain/$job" 2>/dev/null || true
        launchctl bootstrap "$domain" "$plist"
      else
        rm "$plist.new"
        launchctl print "$domain/$job" >/dev/null 2>&1 || launchctl bootstrap "$domain" "$plist"
      fi
    done
    if [[ -n $old && $old != "$dest" ]]; then
      (set -a; [[ -f $env_file ]] && . "$env_file"; "$bun" "$dest/agent/bin/nako-bun.ts" handoff >/dev/null) || refused
      [[ -f $portal_config ]] && portal_changed && launchctl kickstart -k "$domain/bot.nako.portal"
    fi
    ;;
  *)
    say "installed. run 'nako serve' to start it; rerun this script to update."
    exit 0
    ;;
esac
if [[ -z $old ]]; then
  say "installed $version and started it. it checks for $channel updates every 15 minutes."
elif [[ $old != "$dest" ]]; then
  say "updated ${old##*/} -> $version"
fi

in_use() { ps -axo command= | grep -qF -- "$1/"; }
# Keep the three newest releases for rollback, plus any release a process still runs from.
ls -1dt "$root"/releases/*/ | sed 's:/$::' | tail -n +4 | while read -r dir; do
  [[ $dir == "$(readlink -f "$root/current")" || $dir == "$(readlink -f "$root/supervisor")" ]] && continue
  in_use "$dir" && continue
  rm -rf -- "$dir"
done
