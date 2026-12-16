#!/bin/sh
# GitHub Pages 用のデモ版を docs/ に作る（docs/ の中身はすべてこのスクリプトが作り直す）。
#
#   ./scripts/build-pages.sh
#
# GitHub Pages では PHP が動かないので、画面（pages/*.html・public/css・public/js）は本番と同じものを使い、
# サーバーの代わりに demo/backend.js（ブラウザの中で動く API。データは localStorage）を読み込ませる。
# また Pages はリポジトリ名のサブパス（https://<user>.github.io/<repo>/）で配信されるので、
# 「/css/...」「/api/...」のような絶対パスを相対パスに書き換える。
#
# public/ や pages/ を変えたら、これを流し直して docs/ もコミットする。
set -eu

cd "$(dirname "$0")/.."
OUT=docs

rm -rf "$OUT"
mkdir -p "$OUT/demo"
cp -R public/css public/js "$OUT/"
cp demo/backend.js demo/demo.css "$OUT/demo/"
# Jekyll で加工させない（そのままのファイルを配信する）
touch "$OUT/.nojekyll"

# 置き換え。対象の文字列が見つからなければ（元のファイルが変わっていれば）止める
replace() {
  file=$1
  from=$2
  to=$3
  if ! grep -qF -- "$from" "$file"; then
    echo "build-pages: $file に「$from」が見つかりません。scripts/build-pages.sh を直してください" >&2
    exit 1
  fi
  FROM=$from TO=$to perl -pi -e 's/\Q$ENV{FROM}\E/$ENV{TO}/g' "$file"
}

# --- HTML: ログイン画面を入口（index.html）にする ---
build_page() {
  src=$1
  dest=$2
  page=$3
  cp "pages/$src" "$OUT/$dest"
  replace "$OUT/$dest" 'href="/css/' 'href="css/'
  replace "$OUT/$dest" 'src="/js/' 'src="js/'
  extra=''
  if [ "$page" = login ]; then
    extra='  <link rel="stylesheet" href="demo/demo.css" />
'
  fi
  # 画面の JS（type="module"）より先にサーバー代わりを読み込む
  replace "$OUT/$dest" '</head>' "${extra}  <script src=\"demo/backend.js\" data-page=\"$page\"></script>
</head>"
}
build_page login.html index.html login
build_page register.html register.html register
build_page admin.html admin.html admin
replace "$OUT/register.html" 'href="/admin"' 'href="admin.html"'
replace "$OUT/admin.html" 'href="/register"' 'href="register.html"'

# --- JS: API と画面のパスを相対にする ---
replace "$OUT/js/api.js" "'/api/" "'api/"
replace "$OUT/js/api.js" '`/api/' '`api/'
replace "$OUT/js/api.js" "'/login'" "'index.html'"
replace "$OUT/js/login.js" "'/api/login'" "'api/login'"
replace "$OUT/js/login.js" "'/register'" "'register.html'"
replace "$OUT/js/login.js" "'/admin'" "'admin.html'"
replace "$OUT/js/register.js" "'/admin'" "'admin.html'"
# Service Worker は使わない（github.io は他のリポジトリのページと同じオリジンなので、キャッシュを持ち込まない）
replace "$OUT/js/register.js" "navigator.serviceWorker.register('/sw.js')" "Promise.resolve()"

# --- 確認: 絶対パスが残っていないか ---
if grep -rnE "([\"'\`])/[A-Za-z]" "$OUT"/*.html "$OUT"/js; then
  echo "build-pages: 上の行に絶対パスが残っています（GitHub Pages のサブパスで壊れます）。scripts/build-pages.sh に置き換えを足してください" >&2
  exit 1
fi

echo "docs/ を作りました。確認: ./scripts/pages-preview.sh → http://127.0.0.1:8097/pos-register/"
