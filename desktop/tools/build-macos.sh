#!/bin/bash
# The macOS app: "fpvOS Companion.app" (Tauri's bundle, ad-hoc signed, the
# license inside), zipped with the app at the top level as the page's Terminal
# one-liner needs, as fpvOS-Companion-macOS.zip in OUT (default desktop/dist);
# and the same program as "fpvOS Companion Next.app", fpvOS-Companion-Next-macOS.zip.
#   desktop/tools/build-macos.sh
# Needs the Tauri CLI (cargo install tauri-cli --version '^2').
# FPVOS_BETAFPV_STOCK_PASSWORDS (comma-separated), when set, is built in (policy::secret),
# scrambled: checked below.
set -euo pipefail
DESKTOP=$(cd "$(dirname "$0")/.." && pwd)
OUT=${OUT:-$DESKTOP/dist}
cd "$DESKTOP"
[ "$(uname)" = Darwin ] || { echo "the macOS app builds on a Mac" >&2; exit 1; }

cargo tauri build --bundles app -- --locked
tools/no-plain-passwords.sh target/release/fpvos-companion
tools/bundle-next.sh app
mkdir -p "$OUT"
pack() {   # app name, zip
  local app="target/release/bundle/macos/$1.app"
  cp ../LICENSE "$app/Contents/Resources/LICENSE.txt"
  codesign --force --deep --sign - "$app"
  codesign --verify --strict "$app"
  rm -f "$OUT/$2"
  ditto -c -k --keepParent "$app" "$OUT/$2"
  ls -la "$OUT/$2"
}
pack "fpvOS Companion" fpvOS-Companion-macOS.zip
pack "fpvOS Companion Next" fpvOS-Companion-Next-macOS.zip
