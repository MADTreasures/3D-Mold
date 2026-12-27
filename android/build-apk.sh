#!/usr/bin/env bash
# Builds the 3D-Mold APKs (release + debug) from whatever is in app/src/main/assets/www
# and copies the release APK to <repo>/dist/3D-Mold-<versionName>.apk.
#
# It does NOT build the web app: put the web bundle into app/src/main/assets/www first.
#
# Usage: ./build-apk.sh [extra gradle arguments]
set -euo pipefail

ANDROID_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$ANDROID_DIR/.." && pwd)"
DIST_DIR="$REPO_DIR/dist"
WWW_DIR="$ANDROID_DIR/app/src/main/assets/www"

cd "$ANDROID_DIR"

if [[ ! -f "$WWW_DIR/index.html" ]]; then
  echo "error: $WWW_DIR/index.html is missing - copy the web build there first." >&2
  exit 1
fi

# Gradle needs to know where the Android SDK is.
if [[ ! -f local.properties ]]; then
  SDK_DIR="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-/opt/android-sdk}}"
  if [[ ! -d "$SDK_DIR" ]]; then
    echo "error: Android SDK not found; set ANDROID_HOME or create android/local.properties." >&2
    exit 1
  fi
  echo "sdk.dir=$SDK_DIR" > local.properties
fi

# Signing key. It is not part of the repository; a new one is created when none is there.
# APKs signed with different keys cannot update each other: keep android/keystore/ if you
# want to install new builds over old ones.
KEYSTORE="$ANDROID_DIR/keystore/debug.keystore"
if [[ ! -f "$KEYSTORE" ]]; then
  mkdir -p "$(dirname "$KEYSTORE")"
  keytool -genkeypair -keystore "$KEYSTORE" -storepass android -keypass android \
    -alias androiddebugkey -keyalg RSA -keysize 2048 -validity 14600 \
    -dname "CN=3D-Mold Debug, C=CH" >/dev/null
  echo "Created a new signing key: $KEYSTORE"
fi

TASKS=(:app:assembleRelease :app:assembleDebug)
if ! ./gradlew "$@" "${TASKS[@]}"; then
  # All dependencies are cached after the first build; a flaky or rate-limited network
  # must not break later builds, so try once more without touching the network.
  echo "warning: build failed, retrying in offline mode..." >&2
  ./gradlew --offline "$@" "${TASKS[@]}"
fi

RELEASE_APK="$ANDROID_DIR/app/build/outputs/apk/release/app-release.apk"
DEBUG_APK="$ANDROID_DIR/app/build/outputs/apk/debug/app-debug.apk"
METADATA="$ANDROID_DIR/app/build/outputs/apk/release/output-metadata.json"
[[ -f "$RELEASE_APK" ]] || { echo "error: $RELEASE_APK was not produced." >&2; exit 1; }

VERSION_NAME="$(sed -n 's/.*"versionName"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$METADATA" | head -n 1)"
[[ -n "$VERSION_NAME" ]] || { echo "error: cannot read versionName from $METADATA." >&2; exit 1; }

mkdir -p "$DIST_DIR"
TARGET="$DIST_DIR/3D-Mold-$VERSION_NAME.apk"
cp -f "$RELEASE_APK" "$TARGET"

echo
echo "Release APK: $TARGET ($(du -h "$TARGET" | cut -f1))"
echo "Debug APK:   $DEBUG_APK"
