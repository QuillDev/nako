#!/usr/bin/env bash
# Builds the Android app into android/dist/nako-blood.apk. VERSION and VERSION_CODE name it.
# NAKO_RUNE_ANDROID_KEYSTORE and _PASSWORD sign it; without them it gets this machine's debug key.
set -euo pipefail
umask 077
cd "$(dirname "$0")"
BLOOD=${BLOOD:-$HOME/.blood/toolchains/v0.0.24/blood}
sdk=${ANDROID_HOME:-$HOME/.local/share/android-toolchain/sdk}
export ANDROID_NDK_HOME=${ANDROID_NDK_HOME:-$(ls -1d "$sdk"/ndk/* | sort -V | tail -n 1)}
deps=${NAKO_ANDROID_DEPS:-$HOME/.cache/nako-android-deps}
api=29
version=${VERSION:-0.1.0-dev} code=${VERSION_CODE:-$(($(date +%s) / 60))}
tools=$(ls -1d "$sdk"/build-tools/* | sort -V | tail -n 1)
jar=$(ls -1d "$sdk"/platforms/android-* | sort -V | tail -n 1)/android.jar
bin=$ANDROID_NDK_HOME/toolchains/llvm/prebuilt/linux-x86_64/bin
cc=("$bin/clang" "--target=aarch64-linux-android$api" -O2 -fPIC -fvisibility=hidden -Wall -Wextra)
[[ -f $deps/lib/libcrypto.a ]] || NAKO_ANDROID_DEPS=$deps bash deps.sh

rm -rf dist/obj
mkdir -p dist/{obj,lib,apk/lib/arm64-v8a,dex}
kit=(-std=gnu23 -Wno-sign-compare -Wno-unused-function -Iinc -I../nako-native/ui/kit/ui -I../nako-native/ui/kit/ui/linux -I../nako-native/ui/kit/ui/mac -I"$deps/include" -I"$deps/include/freetype2" -I"$deps/include/harfbuzz")
"${cc[@]}" "${kit[@]}" -c ../nako-native/ui/kit/ui/linux/text_linux.c -o dist/obj/text.o
# Build the shared font cache on its own, keeping its two file-local hooks for Blood.
"${cc[@]}" "${kit[@]}" -x c -Wno-pragma-once-outside-header \
  '-Dui_measure_note_face=__attribute__((used)) ui_measure_note_face' \
  '-Dui_measure_forget_text=__attribute__((used)) ui_measure_forget_text' \
  -c ../nako-native/ui/kit/ui/linux/measure_linux.h -o dist/obj/measure.o
"$bin/llvm-objcopy" --globalize-symbol ui_measure_note_face --globalize-symbol ui_measure_forget_text dist/obj/measure.o
# Zero-initialized storage for the activity and the window, shared by all native threads.
printf '.comm nako_android_phone,128,8\n.comm ui_android_state,256,8\n' | "$bin/clang" "--target=aarch64-linux-android$api" -x assembler -c - -o dist/obj/state.o
# The library shows only what the app calls. It leaves out the desktop libraries the text code asks Linux for.
printf '{ global: ui_text_*; ui_measure_*; ui_android_state; nako_*; local: *; };\n' > dist/obj/names
"$bin/llvm-objcopy" --remove-section=.deplibs dist/obj/measure.o
"$bin/llvm-objcopy" --remove-section=.deplibs dist/obj/text.o
for f in dist/obj/*.o; do "$bin/llvm-objcopy" --wildcard --set-symbol-visibility 'ui_*=default' --set-symbol-visibility 'nako_*=default' "$f"; done
"$bin/clang++" "--target=aarch64-linux-android$api" -shared -static-libstdc++ -Wl,-soname,libnako_native.so -Wl,-z,max-page-size=16384 -Wl,--gc-sections -Wl,--no-undefined -Wl,-s \
  -Wl,--version-script=dist/obj/names dist/obj/*.o "$deps"/lib/lib{harfbuzz,freetype}.a -landroid -llog -ldl -lm -lz -o dist/lib/libnako_native.so
cp "$deps"/lib/lib{ssl,crypto}.a dist/lib/
(cd .. && "$BLOOD" build nako_android --target aarch64-linux-android --emit cdylib -o android/dist/lib/libnako_host.so)

rm -rf dist/apk dist/dex dist/java dist/java.jar && mkdir -p dist/apk/{lib/arm64-v8a,assets/things/fonts} dist/dex
cp dist/lib/libnako_{native,host}.so dist/apk/lib/arm64-v8a/
cp ../desktop/fonts/*.ttf ../desktop/fonts/Inter-LICENSE.txt dist/apk/assets/things/fonts/
cp ../desktop/{nako,antigravity}.png dist/apk/assets/things/
fields=../nako-native/android-view/src/moe/quill/nativeui
javac --release 11 -cp "$jar" -d dist/java "$fields"/{Fields,FieldMenu,Fingers}.java
(cd dist/java && zip -q -r ../java.jar .)
kotlinc -cp "$jar:dist/java.jar" -jvm-target 11 -d dist/classes.jar ../nako-native/android-host/kotlin/*.kt src/bot/nako/blood/*.kt
stdlib=$(dirname "$(readlink -f "$(command -v kotlinc)")")/../lib/kotlin-stdlib.jar
"$tools/d8" --release --lib "$jar" --min-api $api --output dist/dex dist/classes.jar dist/java.jar "$stdlib" 2>dist/d8.log || { cat dist/d8.log; exit 1; }
"$tools/aapt2" compile --dir res -o dist/res.zip
"$tools/aapt2" link -I "$jar" --manifest AndroidManifest.xml --version-code "$code" --version-name "$version" --auto-add-overlay -o dist/raw.apk dist/res.zip
cp dist/dex/classes*.dex dist/apk/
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
