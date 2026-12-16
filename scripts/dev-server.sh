#!/bin/sh
# 手元で動かす（php -S）。.env の初期パスワードを読み、DB は data/dev.db を使う。
#   ./scripts/dev-server.sh [ポート]
set -eu
cd "$(dirname "$0")/.."
if [ -f .env ]; then
  set -a
  . ./.env
  set +a
fi
# config/config.php（本番用）ではなく .env の値を使う
export POS_CONFIG_FILE=/nonexistent
export DB_PATH="${DEV_DB_PATH:-$(pwd)/data/dev.db}"
exec php -S "127.0.0.1:${1:-8096}" -t public public/index.php
