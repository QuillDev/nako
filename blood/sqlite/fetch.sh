#!/bin/bash
# Gets the SQLite source and builds the library this package links, the same release Bun 1.4.5 has. Anything before 3.51.3 can corrupt a database
# that two processes write (https://www.sqlite.org/wal.html#walresetbug), so never build an older one.
set -euo pipefail
cd "$(dirname "$0")"
want=e2b869d3003b33c942b7dd7063604fbc53553e1b66609570df39b9b7b558ee81
check() { [ -f "$1" ] && [ "$(openssl dgst -sha3-256 -r "$1" | cut -d' ' -f1)" = "$want" ]; }
flags="-O2 -march=x86-64-v3 -DSQLITE_THREADSAFE=1 -DSQLITE_ENABLE_FTS5 -DSQLITE_ENABLE_MATH_FUNCTIONS -DSQLITE_ENABLE_COLUMN_METADATA -DSQLITE_OMIT_LOAD_EXTENSION"
# The library is built again when the source or the flags change.
built="$want $flags"
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
build() {
  [ -f libnako_sqlite3.a ] && [ "$(cat libnako_sqlite3.built 2>/dev/null)" = "$built" ] && return 0
  # Checkouts share one compiled copy for each source, flags and compiler.
  local key cached
  key=$({ echo "$built"; ${CC:-clang} --version; } | sha256sum | cut -d' ' -f1)
  cached=${XDG_CACHE_HOME:-$HOME/.cache}/nako-sqlite/$key.a
  if [ ! -f "$cached" ]; then
    ${CC:-clang} $flags -c sqlite3.c -o "$tmp/sqlite3.o"
    ar rcs "$tmp/lib.a" "$tmp/sqlite3.o"
    mkdir -p "${cached%/*}"
    cp "$tmp/lib.a" "$cached.$$"
    mv "$cached.$$" "$cached"
  fi
  cp "$cached" "$tmp/lib.a"
  mv "$tmp/lib.a" libnako_sqlite3.a
  echo "$built" >libnako_sqlite3.built
}
if check sqlite3.c && [ -f sqlite3.h ]; then build; exit 0; fi
curl -fsS --max-time 120 -o "$tmp/a.zip" https://www.sqlite.org/2026/sqlite-amalgamation-3540100.zip
unzip -q -j "$tmp/a.zip" '*/sqlite3.c' '*/sqlite3.h' -d "$tmp"
check "$tmp/sqlite3.c" || { echo "sqlite3.c isn't the expected release" >&2; exit 1; }
mv "$tmp/sqlite3.c" "$tmp/sqlite3.h" .
build
