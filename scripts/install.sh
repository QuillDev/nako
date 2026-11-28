#!/usr/bin/env bash
# Nako one-line installer for macOS and Linux.
set -euo pipefail

REPO_URL="${NAKO_REPO_URL:-https://github.com/QuillDev/nako.git}"
BRANCH="${NAKO_BRANCH:-main}"
INSTALL_DIR="${NAKO_INSTALL_DIR:-${XDG_DATA_HOME:-$HOME/.local/share}/nako/app}"
BIN_DIR="${NAKO_BIN_DIR:-$HOME/.local/bin}"

say() { printf 'nako: %s\n' "$*"; }
die() { printf 'nako: %s\n' "$*" >&2; exit 1; }

command -v git >/dev/null 2>&1 || die "git is required. install git and try again."
command -v curl >/dev/null 2>&1 || die "curl is required. install curl and try again."

find_bun() {
  if command -v bun >/dev/null 2>&1; then
    command -v bun
  elif [[ -x "$HOME/.bun/bin/bun" ]]; then
    printf '%s\n' "$HOME/.bun/bin/bun"
  else
    return 1
  fi
}

if ! BUN_BIN="$(find_bun)"; then
  say "installing bun..."
  curl -fsSL https://bun.sh/install | bash
  BUN_BIN="$(find_bun)" || die "bun installed but was not found on PATH or in ~/.bun/bin"
fi

mkdir -p "$(dirname "$INSTALL_DIR")"
if [[ -d "$INSTALL_DIR/.git" ]]; then
  say "updating $INSTALL_DIR..."
  git -C "$INSTALL_DIR" fetch --depth 1 origin "$BRANCH"
  git -C "$INSTALL_DIR" checkout -q "$BRANCH"
  git -C "$INSTALL_DIR" merge --ff-only FETCH_HEAD
elif [[ -e "$INSTALL_DIR" ]]; then
  die "$INSTALL_DIR already exists and is not a git checkout (set NAKO_INSTALL_DIR to install elsewhere)"
else
  say "cloning $REPO_URL into $INSTALL_DIR..."
  git clone --depth 1 --branch "$BRANCH" "$REPO_URL" "$INSTALL_DIR"
fi

say "installing dependencies..."
(cd "$INSTALL_DIR/agent" && "$BUN_BIN" install --frozen-lockfile --production)

mkdir -p "$BIN_DIR"
cat >"$BIN_DIR/nako" <<EOF
#!/usr/bin/env bash
set -euo pipefail
BUN_BIN="\$(command -v bun 2>/dev/null || printf '%s' "$BUN_BIN")"
exec "\$BUN_BIN" "$INSTALL_DIR/agent/bin/nako-bun.ts" "\$@"
EOF
chmod +x "$BIN_DIR/nako"

say "installed to $BIN_DIR/nako"
case ":${PATH:-}:" in
  *":$BIN_DIR:"*) ;;
  *) say "add $BIN_DIR to your PATH to run 'nako' from anywhere" ;;
esac
say "next: run 'nako auth' to sign in, then 'nako serve'"
