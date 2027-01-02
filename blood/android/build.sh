#!/usr/bin/env bash
# Builds the Android app into android/dist/nako-blood.apk. VERSION and VERSION_CODE name it.
# NAKO_RUNE_ANDROID_KEYSTORE and _PASSWORD sign it; without them it gets this machine's debug key.
set -euo pipefail
umask 077
cd "$(dirname "$0")"
BLOOD=${BLOOD:-$HOME/.blood/toolchains/v0.0.30/blood}
sdk=${ANDROID_HOME:-$HOME/.local/share/android-toolchain/sdk}
export ANDROID_NDK_HOME=${ANDROID_NDK_HOME:-$(ls -1d "$sdk"/ndk/* | sort -V | tail -n 1)}
deps=${NAKO_ANDROID_DEPS:-$HOME/.cache/nako-android-deps}
api=29
version=${VERSION:-0.1.0-dev} code=${VERSION_CODE:-$(($(date +%s) / 60))}
tools=$(ls -1d "$sdk"/build-tools/* | sort -V | tail -n 1)
jar=$(ls -1d "$sdk"/platforms/android-* | sort -V | tail -n 1)/android.jar
bin=$ANDROID_NDK_HOME/toolchains/llvm/prebuilt/linux-x86_64/bin
cc=("$bin/clang" "--target=aarch64-linux-android$api" -O2 -fPIC -fvisibility=hidden -Wall -Wextra)
[[ -f $deps/lib/libharfbuzz.a && -f $deps/lib/libfreetype.a && -f $deps/include/harfbuzz/hb.h && -f $deps/include/freetype2/ft2build.h ]] || NAKO_ANDROID_DEPS=$deps bash deps.sh

cache=$deps/build-cache
mkdir -p "$cache" dist/lib

# Cache libnako_native.so by its C sources, headers, static deps, NDK and script.
native_key=$({
  printf '%s\n' "$ANDROID_NDK_HOME" "$api"
  {
    printf '%s\n' build.sh ../nako-native/window/host/shell/linux/text_linux.c ../nako-native/window/host/shell/linux/measure_linux.h "$deps"/lib/lib{harfbuzz,freetype}.a
    find inc ../nako-native/window/host/shell -type f -name '*.h'
  } | LC_ALL=C sort | xargs -d '\n' sha256sum
} | sha256sum | cut -d' ' -f1)
native_cached=$cache/native-$native_key.so
if [[ ! -f $native_cached ]]; then
  rm -rf dist/obj && mkdir -p dist/obj
  kit=(-std=gnu23 -Wno-sign-compare -Wno-unused-function -Iinc -I../nako-native/window/host/shell -I"$deps/include" -I"$deps/include/freetype2" -I"$deps/include/harfbuzz")
  "${cc[@]}" "${kit[@]}" -c ../nako-native/window/host/shell/linux/text_linux.c -o dist/obj/text.o
  # Build the shared font cache on its own, keeping its two file-local hooks for Blood.
  "${cc[@]}" "${kit[@]}" -x c -Wno-pragma-once-outside-header \
    '-Dui_measure_note_face=__attribute__((used)) ui_measure_note_face' \
    '-Dui_measure_forget_text=__attribute__((used)) ui_measure_forget_text' \
    -c ../nako-native/window/host/shell/linux/measure_linux.h -o dist/obj/measure.o
  "$bin/llvm-objcopy" --globalize-symbol ui_measure_note_face --globalize-symbol ui_measure_forget_text dist/obj/measure.o
  # Zero-initialized storage for the activity and the window, shared by all native threads.
  printf '.comm nako_android_phone,128,8\n.comm ui_android_state,256,8\n' | "$bin/clang" "--target=aarch64-linux-android$api" -x assembler -c - -o dist/obj/state.o
  # The library shows only what the app calls. It leaves out the desktop libraries the text code asks Linux for.
  printf '{ global: ui_text_*; ui_measure_*; ui_android_state; nako_*; local: *; };\n' > dist/obj/names
  "$bin/llvm-objcopy" --remove-section=.deplibs dist/obj/measure.o
  "$bin/llvm-objcopy" --remove-section=.deplibs dist/obj/text.o
  for f in dist/obj/*.o; do "$bin/llvm-objcopy" --wildcard --set-symbol-visibility 'ui_*=default' --set-symbol-visibility 'nako_*=default' "$f"; done
  tmp_native=$(mktemp "$cache/.native.XXXXXX")
  if ! "$bin/clang++" "--target=aarch64-linux-android$api" -shared -static-libstdc++ -Wl,-soname,libnako_native.so -Wl,-z,max-page-size=16384 -Wl,--gc-sections -Wl,--no-undefined -Wl,-s \
    -Wl,--version-script=dist/obj/names dist/obj/*.o "$deps"/lib/lib{harfbuzz,freetype}.a -landroid -llog -ldl -lm -lz -o "$tmp_native"; then
    rm -f "$tmp_native"
    exit 1
  fi
  mv -f "$tmp_native" "$native_cached"
  ls -1t "$cache"/native-*.so 2>/dev/null | tail -n +3 | xargs -r rm -f
fi
cp "$native_cached" dist/lib/libnako_native.so

# Cache Java/Kotlin DEX and compiled resources, building misses alongside Blood.
fields=../nako-native/platform/android/view/src/moe/quill/nativeui
java_sources=("$fields"/{Fields,FieldMenu,Fingers}.java ../nako-native/platform/android/{stream/src/moe/quill/platform/StreamHost,voice/src/moe/quill/platform/{VoiceCall,VoiceService}}.java)
stdlib=$(dirname "$(readlink -f "$(command -v kotlinc)")")/../lib/kotlin-stdlib.jar
dex_key=$({
  printf '%s\n' "$api" "$tools" "$jar" "$stdlib"
  stat -c '%n %s %Y' "$jar" "$stdlib" "$tools/d8" "$(readlink -f "$(command -v javac)")" "$(readlink -f "$(command -v kotlinc)")"
  printf '%s\n' build.sh media.sha256 "${java_sources[@]}" ../nako-native/platform/android/view/kotlin/*.kt src/bot/nako/blood/*.kt | LC_ALL=C sort | xargs -d '\n' sha256sum
} | sha256sum | cut -d' ' -f1)
res_key=$({
  stat -c '%n %s %Y' "$tools/aapt2"
  { printf '%s\n' build.sh; find res -type f; } | LC_ALL=C sort | xargs -d '\n' sha256sum
} | sha256sum | cut -d' ' -f1)
dex_cached=$cache/dex-$dex_key
res_cached=$cache/res-$res_key.zip

(
  if [[ ! -d $dex_cached || ! -f $res_cached ]]; then
    work=$(mktemp -d "$cache/.prep.XXXXXX"); trap 'rm -rf "$work"' EXIT
    if [[ ! -d $dex_cached ]]; then
      mkdir -p "$work/java" "$work/dex"
      # StreamHost needs Media3 and its runtime dependencies. Only use the code from each AAR.
      media=()
      classpath=$jar
      while read -r sha path; do
        file=$deps/${path##*/}
        if [[ ! -f $file ]] || ! echo "$sha  $file" | sha256sum --status -c -; then
          base=https://dl.google.com/dl/android/maven2
          if [[ $path == com/google/* ]]; then base=https://repo.maven.apache.org/maven2; fi
          curl -fsSL --max-time 120 -o "$work/download" "$base/$path"
          echo "$sha  $work/download" | sha256sum --quiet -c -
          mv "$work/download" "$file"
        fi
        if [[ $file == *.aar ]]; then
          unzip -p "$file" classes.jar >"$work/${file##*/}.jar"
          file=$work/${file##*/}.jar
        fi
        media+=("$file")
        classpath+=:$file
      done < media.sha256
      javac --release 11 -cp "$classpath:$stdlib" -d "$work/java" "${java_sources[@]}"
      (cd "$work/java" && zip -q -r "$work/java.jar" .)
      kotlinc -cp "$classpath:$work/java.jar" -jvm-target 11 -d "$work/classes.jar" ../nako-native/platform/android/view/kotlin/*.kt src/bot/nako/blood/*.kt
      "$tools/d8" --release --lib "$jar" --min-api $api --output "$work/dex" "$work/classes.jar" "$work/java.jar" "$stdlib" "${media[@]}" 2>"$work/d8.log" || { cat "$work/d8.log"; exit 1; }
      mv "$work/dex" "$dex_cached" 2>/dev/null || [[ -d $dex_cached ]]
      ls -1dt "$cache"/dex-* 2>/dev/null | tail -n +3 | xargs -r rm -rf
    fi
    if [[ ! -f $res_cached ]]; then
      "$tools/aapt2" compile --dir res -o "$work/res.zip"
      mv -f "$work/res.zip" "$res_cached"
      ls -1t "$cache"/res-*.zip 2>/dev/null | tail -n +3 | xargs -r rm -f
    fi
  fi
) &
prep_pid=$!

build_failed=0
(cd .. && "$BLOOD" build nako_android --opt 1 --lto off --target aarch64-linux-android --emit cdylib -o android/dist/lib/libnako_host.so) || build_failed=1
wait "$prep_pid" || build_failed=1
if (( build_failed )); then exit 1; fi

rm -rf dist/apk dist/raw.apk dist/aligned.apk && mkdir -p dist/apk/{lib/arm64-v8a,assets/things/fonts}
cp dist/lib/libnako_{native,host}.so dist/apk/lib/arm64-v8a/
cp ../desktop/fonts/*.ttf ../desktop/fonts/Inter-LICENSE.txt dist/apk/assets/things/fonts/
cp ../desktop/{nako,antigravity}.png dist/apk/assets/things/
"$tools/aapt2" link -I "$jar" --manifest AndroidManifest.xml --version-code "$code" --version-name "$version" --auto-add-overlay -o dist/raw.apk "$res_cached"
cp "$dex_cached"/classes*.dex dist/apk/
(cd dist/apk && zip -q -r ../raw.apk .)
"$tools/zipalign" -f -P 16 4 dist/raw.apk dist/aligned.apk
if [[ -n ${NAKO_RUNE_ANDROID_KEYSTORE:-} ]]; then
  key=$(mktemp); trap 'rm -f "$key"' EXIT
  base64 -d <<<"$NAKO_RUNE_ANDROID_KEYSTORE" >"$key"
  "$tools/apksigner" sign --ks "$key" --ks-key-alias "${NAKO_RUNE_ANDROID_KEY_ALIAS:-nako-rune}" --ks-pass env:NAKO_RUNE_ANDROID_KEYSTORE_PASSWORD --out dist/nako-blood.apk dist/aligned.apk
else
  key=$HOME/.android/debug.keystore
  [[ -f $key ]] || { mkdir -p "$HOME/.android"; keytool -genkeypair -noprompt -keystore "$key" -storepass android -keypass android -alias androiddebugkey -keyalg RSA -keysize 2048 -validity 10000 -dname "CN=Android Debug" 2>/dev/null; }
  "$tools/apksigner" sign --ks "$key" --ks-pass pass:android --out dist/nako-blood.apk dist/aligned.apk
fi
echo "built dist/nako-blood.apk ($(stat -c %s dist/nako-blood.apk) bytes)"
