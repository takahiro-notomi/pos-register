#!/bin/sh
# docs/（GitHub Pages 用デモ版）を、本番と同じくサブパス /pos-register/ の下で配信して確かめる。
#
#   ./scripts/pages-preview.sh [ポート]   → http://127.0.0.1:8097/pos-register/
set -eu

cd "$(dirname "$0")/.."
ROOT=$(mktemp -d)
trap 'rm -rf "$ROOT"' EXIT INT TERM
ln -s "$(pwd)/docs" "$ROOT/pos-register"
python3 -m http.server "${1:-8097}" --bind 127.0.0.1 --directory "$ROOT"
