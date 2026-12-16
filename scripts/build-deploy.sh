#!/bin/sh
# 貸与版を共用サーバー（ロリポップなど）に置くファイルを作る。
#   ./scripts/build-deploy.sh <貸与先のサブドメイン>   例: ./scripts/build-deploy.sh shopname-pos-k7q2m9x4p1rd.example.com
#   dist/pos/        … 中身をサーバーの pos/ にそのままアップロードする（public/install.php 入り）
#   dist/install.php … 同じ中身を1ファイルにしたもの（pos/public/ に置くだけで展開される。更新時に便利）
#   dist/はじめに.txt … 手順と install.php を開く URL（アップロードしない）
# ローカルの DB、config.php、パスワードは含めない。
set -eu

if [ $# -lt 1 ] || ! printf '%s' "$1" | grep -Eq '^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$'; then
  echo "使い方: $0 <貸与先のサブドメイン>（例: shopname-pos-k7q2m9x4p1rd.example.com）" >&2
  exit 1
fi
export RENTAL_HOST="$1"

cd "$(dirname "$0")/.."
rm -rf dist
mkdir -p dist/pos/config dist/pos/data

cp -R public pages src db dist/pos/
cp VERSION dist/pos/
cp config/.htaccess config/config.example.php dist/pos/config/
cp data/.htaccess data/.gitkeep dist/pos/data/
find dist/pos -name '.DS_Store' -delete

php scripts/build-installer.php
cp dist/install.php dist/pos/public/install.php
