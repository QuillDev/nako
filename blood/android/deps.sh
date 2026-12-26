#!/usr/bin/env bash
# Downloads and builds the arm64 libraries the Android app links into NAKO_ANDROID_DEPS. Each download is checked against its hash.
set -euo pipefail
umask 077
here=$(cd "$(dirname "$0")" && pwd)
out=${NAKO_ANDROID_DEPS:-$HOME/.cache/nako-android-deps}
sdk=${ANDROID_HOME:-$HOME/.local/share/android-toolchain/sdk}
export ANDROID_NDK_ROOT=${ANDROID_NDK_HOME:-$(ls -1d "$sdk"/ndk/* | sort -V | tail -n 1)}
export PATH=$ANDROID_NDK_ROOT/toolchains/llvm/prebuilt/linux-x86_64/bin:$PATH
api=29
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
cd "$tmp"
get() { curl -fsSL --max-time 300 -o "$1" "$3"; echo "$2  $1" | sha256sum -c --quiet; }
get ft.tar.gz 87c7f1f8699b91e89f773f7dcfa505b044e1dae67f62a55d4e29c3afdcac4fb8 https://github.com/freetype/freetype/archive/refs/tags/VER-2-15-0.tar.gz
get hb.tar.gz 4e0a74d85b38a5ade5e4556e00d07fbfb9fa6b0ef24816949d46518fea89e2df https://github.com/harfbuzz/harfbuzz/archive/refs/tags/15.2.0.tar.gz
get ossl.tar.gz 809c73022dfbda5dc7c6c6908cb838d59cbbace61c02f4e6b5cbf0b3c456ca03 https://github.com/openssl/openssl/releases/download/openssl-3.5.10/openssl-3.5.10.tar.gz
mkdir -p ft hb ossl obj "$out"/{lib,include}
tar xzf ft.tar.gz -C ft --strip-components 1
tar xzf hb.tar.gz -C hb --strip-components 1
tar xzf ossl.tar.gz -C ossl --strip-components 1

cc=(clang "--target=aarch64-linux-android$api" -O2 -fPIC)
for f in autofit/autofit cff/cff base/ftbase base/ftbbox base/ftbitmap base/ftdebug base/ftglyph gzip/ftgzip base/ftinit base/ftmm base/ftsystem psaux/psaux pshinter/pshinter psnames/psnames raster/raster sfnt/sfnt smooth/smooth truetype/truetype; do
  "${cc[@]}" -DFT2_BUILD_LIBRARY '-DFT_CONFIG_MODULES_H=<nako_ftmodule.h>' -I"$here/inc" -Ift/include -c "ft/src/$f.c" -o "obj/${f##*/}.o"
done
llvm-ar rcs "$out/lib/libfreetype.a" obj/*.o
clang++ "--target=aarch64-linux-android$api" -O2 -fPIC -std=c++17 -fno-exceptions -fno-rtti -DHAVE_FREETYPE=1 -Ift/include -c hb/src/harfbuzz.cc -o harfbuzz.o
llvm-ar rcs "$out/lib/libharfbuzz.a" harfbuzz.o
(cd ossl && ./Configure android-arm64 -D__ANDROID_API__=$api no-shared no-tests no-apps no-docs no-engine no-legacy >/dev/null && make -s -j"$(nproc)" build_libs >/dev/null)

rm -rf "$out"/include/{freetype2,harfbuzz,openssl}
mkdir -p "$out/include/harfbuzz"
cp -r ft/include "$out/include/freetype2"
cp hb/src/*.h "$out/include/harfbuzz/"
cp -r ossl/include/openssl "$out/include/"
# build.sh looks for libcrypto.a, so these go last.
cp ossl/lib{ssl,crypto}.a "$out/lib/"
