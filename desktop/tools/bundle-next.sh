#!/bin/bash
# "fpvOS Companion Next", the app on the next branch's page (/next/): the
# program `cargo tauri build` has just made, packaged a second time under
# another name (next.conf.json). Nothing is compiled: the executable's name
# tells it which app it is (src/variant.rs).
#   desktop/tools/bundle-next.sh BUNDLES      app | nsis | appimage,deb
set -euo pipefail
cd "$(dirname "$0")/.."
EXE=""; [ "${OS:-}" = Windows_NT ] && EXE=.exe
BIN=${CARGO_TARGET_DIR:-target}/release
[ -f "$BIN/fpvos-companion$EXE" ] || { echo "no $BIN/fpvos-companion$EXE: run cargo tauri build first" >&2; exit 1; }
cp "$BIN/fpvos-companion$EXE" "$BIN/fpvos-companion-next$EXE"
cargo tauri bundle --bundles "$1" --config next.conf.json
