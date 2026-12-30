#!/usr/bin/env bash
# Builds nako-listen, which turns live speech into words: build.sh <output folder>. Puts it there with the licenses of what it contains.
# The speech library is built once per pinned commit. It needs git, clang and either cmake or uv.
set -euo pipefail
out=$(realpath -m "$1")
cd "$(dirname "$0")"
ref=7e3eca579c05792b37a693c322866ef3a4f097a3
lib=$PWD/transcribe/$ref
if [[ ! -f $lib/built ]]; then
  rm -rf transcribe; mkdir -p transcribe
  git init -q transcribe/src
  git -C transcribe/src fetch -q --depth 1 https://github.com/anomalyco/transcribe.cpp.git "$ref"
  git -C transcribe/src checkout -q --detach FETCH_HEAD
  git -C transcribe/src submodule update -q --init --recursive --depth 1
  if command -v cmake >/dev/null; then cmake=(cmake); else cmake=(uvx cmake@4.5.2); fi
  "${cmake[@]}" -S transcribe/src -B transcribe/build -DCMAKE_BUILD_TYPE=Release -DCMAKE_INSTALL_PREFIX="$lib" -DCMAKE_INSTALL_LIBDIR=lib \
    -DBUILD_SHARED_LIBS=OFF -DTRANSCRIBE_BUILD_SHARED=OFF -DTRANSCRIBE_BUILD_TESTS=OFF -DTRANSCRIBE_BUILD_EXAMPLES=OFF -DTRANSCRIBE_BUILD_TOOLS=OFF \
    -DTRANSCRIBE_USE_OPENMP=OFF -DTRANSCRIBE_USE_SYSTEM_BLAS=OFF -DTRANSCRIBE_METAL=OFF -DTRANSCRIBE_VULKAN=OFF \
    -DGGML_NATIVE=OFF -DGGML_AVX2=ON -DGGML_FMA=ON -DGGML_F16C=ON -DGGML_CCACHE=OFF >/dev/null
  "${cmake[@]}" --build transcribe/build -j "${BLOOD_JOBS:-$(nproc)}" >/dev/null
  "${cmake[@]}" --install transcribe/build >/dev/null
  cat transcribe/src/LICENSE transcribe/src/THIRD-PARTY-LICENSES.md >"$lib/LICENSES"
  touch "$lib/built"
fi
mkdir -p "$out"
clang -O2 -Wall -Wextra -Werror -I"$lib/include" listen.c -L"$lib/lib" -ltranscribe -lggml -lggml-cpu -lggml-base -lstdc++ -lm -lpthread -ldl -o "$out/nako-listen"
cp "$lib/LICENSES" "$out/nako-listen.LICENSES"
