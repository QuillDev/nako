#!/usr/bin/env bash
# Builds the Windows app as one file: build.sh <version> <output>. Its icon, fonts, pictures and version are inside.
# Needs llvm-rc, and Microsoft's SDK as cargo-xwin unpacks it, in XWIN or its usual cache.
set -euo pipefail
version=$1 out=$(realpath -m "$2")
cd "$(dirname "$0")"
x=${XWIN:-$HOME/.cache/cargo-xwin/xwin}
[[ -d $x/sdk/include && -d $x/crt/include ]] || { echo "No Windows SDK in $x. Run cargo xwin cache xwin first" >&2; exit 1; }
bash ../tls/fetch.sh
printf %s "$version" >VERSION
# Named like a library, so the package can link it.
llvm-rc /fo nako_resources.lib nako.rc
cd ..
LIB="$x/crt/lib/x86_64;$x/sdk/lib/um/x86_64;$x/sdk/lib/ucrt/x86_64" \
  INCLUDE="$x/crt/include;$x/sdk/include/ucrt;$x/sdk/include/um;$x/sdk/include/shared;$x/sdk/include/winrt" \
  CPATH="$x/crt/include:$x/sdk/include/ucrt:$x/sdk/include/um:$x/sdk/include/shared:$x/sdk/include/winrt" \
  "${BLOOD:-blood}" build desktop --target x86_64-pc-windows-msvc -o "$out"
python3 windows/no_console.py "$out"
