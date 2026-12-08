#!/usr/bin/env bash
# Builds the menu bar app "ckanban status.app" (macos/menubar) for both Mac chips, without Xcode's project files:
#   scripts/build-menubar.sh [version] [out dir]   → <out dir>/ckanban status.app (default dist/)
# It is left ad-hoc signed; release.yml signs it with Developer ID, notarizes and staples it. Needs swiftc (Xcode or
# the Command Line Tools). Nothing it writes is in version history (dist/ is ignored).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
VERSION="${1:-dev}"; VERSION="${VERSION#v}"
OUT="${2:-$ROOT/dist}"
SRC="$ROOT/macos/menubar"
APP="$OUT/ckanban status.app"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

for arch in arm64 x86_64; do
  swiftc -O -target "$arch-apple-macos11.0" -o "$TMP/ckanban-status-$arch" "$SRC"/Sources/*.swift
done
rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"
lipo -create -output "$APP/Contents/MacOS/ckanban-status" "$TMP"/ckanban-status-arm64 "$TMP"/ckanban-status-x86_64
# CFBundleVersion must be numbers and dots: a "dev" build gets 0.0.0.
PLIST_VERSION="$VERSION"; [[ "$PLIST_VERSION" =~ ^[0-9]+(\.[0-9]+)*$ ]] || PLIST_VERSION="0.0.0"
sed "s/__VERSION__/$PLIST_VERSION/g" "$SRC/Info.plist" > "$APP/Contents/Info.plist"
printf 'APPL????' > "$APP/Contents/PkgInfo"

# App icon from the board's own icon.
ICONSET="$TMP/AppIcon.iconset"
mkdir -p "$ICONSET"
for s in 16 32 128 256 512; do
  sips -z "$s" "$s" "$ROOT/web/public/icon-512.png" --out "$ICONSET/icon_${s}x${s}.png" >/dev/null
  d=$((s * 2)); [ "$d" -gt 512 ] && d=512
  sips -z "$d" "$d" "$ROOT/web/public/icon-512.png" --out "$ICONSET/icon_${s}x${s}@2x.png" >/dev/null
done
iconutil -c icns "$ICONSET" -o "$APP/Contents/Resources/AppIcon.icns"

codesign --force --sign - "$APP" >/dev/null 2>&1 || true
echo "built ${APP#$ROOT/} (v$VERSION)"
