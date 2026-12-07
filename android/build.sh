#!/usr/bin/env bash
# Builds the Android app: the core's worker bundle → app assets → debug APK.
#   android/build.sh            build only
#   android/build.sh install    + adb install -r on the connected device ($ANDROID_SERIAL picks one)
set -euo pipefail
cd "$(dirname "$0")"
ROOT=..

export JAVA_HOME="${JAVA_HOME:-/opt/homebrew/opt/openjdk@21/libexec/openjdk.jdk/Contents/Home}"
export ANDROID_HOME="${ANDROID_HOME:-/opt/homebrew/share/android-commandlinetools}"

OUT=app/src/main/assets/web
rm -rf "$OUT"
mkdir -p "$OUT"
# Same tree, same node_modules, same overrides as the desktop: one core.
(cd "$ROOT" && bun build src/host/worker.ts --target browser --format esm --outfile "android/$OUT/worker.js" >/dev/null)
(cd "$ROOT" && bun build src/host/worker_page.ts --target browser --format esm --outfile "android/$OUT/host.js" >/dev/null)
cp web/host.html "$OUT/"
cp "$ROOT/node_modules/@sqlite.org/sqlite-wasm/dist/sqlite3.wasm" "$OUT/"
ls -l "$OUT" | awk 'NR>1 {printf "  %-14s %8.1f KB\n", $9, $5/1024}'

./gradlew -q assembleDebug
APK=app/build/outputs/apk/debug/app-debug.apk
ls -lh "$APK" | awk '{print "  " $9 " " $5}'

if [[ "${1:-}" == "install" ]]; then
  adb install -r "$APK"
fi
