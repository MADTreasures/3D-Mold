#!/usr/bin/env bash
# Builds everything: web app -> Android assets -> signed APK in dist/.
#
#   ./build.sh           build web app and APK
#   ./build.sh --test    additionally run the geometry tests and the browser end-to-end test first
#
# Needs Node 20+, JDK 17+ and the Android SDK (ANDROID_HOME or android/local.properties).
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
WWW="$ROOT/android/app/src/main/assets/www"

cd "$ROOT/web"
[[ -d node_modules ]] || npm ci
if [[ "${1:-}" == "--test" ]]; then
  shift
  npm test
fi
npm run build
if [[ "${RUN_E2E:-}" == "1" ]]; then npm run test:e2e; fi

rm -rf "$WWW"
mkdir -p "$WWW"
cp -R "$ROOT/web/dist/." "$WWW/"

"$ROOT/android/build-apk.sh" "$@"
