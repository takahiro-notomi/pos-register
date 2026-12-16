#!/bin/sh
# 貸与版の手元サーバー（scripts/dev-server.sh、ポート 8096）に HTTP で接続して、ログイン・アカウント・権限を確かめる。
#   ./scripts/http-test.sh [ベースURL]
# 管理者のパスワードは .env の INITIAL_ADMIN_* から読み、画面やログには出さない。
set -eu
cd "$(dirname "$0")/.."
BASE="${1:-http://127.0.0.1:8096}"
set -a
. ./.env
set +a

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
FAIL=0
SUFFIX="$(date +%s)"
STAFF_ID="staff$SUFFIX"
STAFF_PW="pw-$(php -r 'echo bin2hex(random_bytes(8));')"

check() { # label expected actual
  if [ "$2" = "$3" ]; then echo "  ok   $1"; else echo "  FAIL $1 (expected $2, got $3) $(head -c 200 "$WORK/body" 2>/dev/null)"; FAIL=$((FAIL + 1)); fi
}

login() { # jar role login_id password
  php -r 'echo json_encode(["role" => $argv[1], "login_id" => $argv[2], "password" => $argv[3]]);' "$2" "$3" "$4" > "$WORK/login.json"
  curl -s -o "$WORK/body" -w '%{http_code}' -c "$1" -b "$1" -H 'Content-Type: application/json' \
    --data-binary @"$WORK/login.json" "$BASE/api/login"
}

csrf() { # jar
  curl -s -b "$1" "$BASE/api/session" | php -r 'echo json_decode(stream_get_contents(STDIN), true)["csrf_token"] ?? "";'
}

api() { # jar method path [json]
  payload='{}'
  if [ $# -ge 4 ]; then payload="$4"; fi
  curl -s -o "$WORK/body" -w '%{http_code}' -b "$1" -c "$1" -X "$2" -H 'Content-Type: application/json' \
    -H "X-CSRF-Token: $(csrf "$1")" -H "X-Device-Id: device-shared-1" -H "Origin: $BASE" \
    --data-binary "$payload" "$BASE$3"
}

body_field() {
  php -r '$b = json_decode(file_get_contents($argv[1]), true); echo '"$1"';' "$WORK/body"
}

echo "ログイン（ロール + ID + パスワード）"
check '管理者でログイン' 200 "$(login "$WORK/admin" admin "$INITIAL_ADMIN_LOGIN_ID" "$INITIAL_ADMIN_PASSWORD")"
check 'セッションにユーザーが入る' "$INITIAL_ADMIN_LOGIN_ID" "$(curl -s -b "$WORK/admin" "$BASE/api/session" > "$WORK/body"; body_field '$b["user"]["login_id"]')"
check '役割が違うと 401' 401 "$(login "$WORK/x" staff "$INITIAL_ADMIN_LOGIN_ID" "$INITIAL_ADMIN_PASSWORD")"
MSG_ROLE="$(body_field '$b["error"]')"
check 'パスワードが違うと 401' 401 "$(login "$WORK/x" admin "$INITIAL_ADMIN_LOGIN_ID" wrong-password-123)"
check 'どれが違っても同じメッセージ' "$MSG_ROLE" "$(body_field '$b["error"]')"
check '存在しない ID も 401（同じメッセージ）' "$MSG_ROLE" "$(login "$WORK/x" staff "nobody$SUFFIX" wrong-password-123 > /dev/null; body_field '$b["error"]')"

echo "アカウント管理"
NEW_USER='{"login_id":"'"$STAFF_ID"'","display_name":"テスト","role":"staff","password":"'"$STAFF_PW"'"}'
check '管理者がスタッフを追加' 201 "$(api "$WORK/admin" POST /api/admin/users "$NEW_USER")"
STAFF_USER_ID="$(body_field '$b["id"]')"
check '応答にパスワードのハッシュを含めない' '' "$(body_field '$b["password_hash"] ?? ""')"
check 'スタッフでログイン' 200 "$(login "$WORK/staff" staff "$STAFF_ID" "$STAFF_PW")"
check 'スタッフは管理APIを使えない' 403 "$(api "$WORK/staff" GET /api/admin/users)"

echo "直前の会計（ユーザー単位）"
ORDER='{"items":[{"menu_item_id":1,"quantity":1}],"received_amount":1000}'
check 'スタッフの会計' 201 "$(api "$WORK/staff" POST /api/orders "$ORDER")"
STAFF_ORDER="$(body_field '$b["id"]')"
check '会計した人が記録される' "$STAFF_USER_ID" "$(body_field '$b["created_user_id"]')"
check '同じ端末で管理者が会計' 201 "$(api "$WORK/admin" POST /api/orders "$ORDER")"
check 'それでもスタッフは自分の直前の会計を修正できる' 200 "$(api "$WORK/staff" PUT "/api/orders/$STAFF_ORDER" '{"items":[{"menu_item_id":1,"quantity":2}],"received_amount":1000,"revision":1}')"

echo "パスワード・無効化でセッションが切れる"
WRONG='{"current_password":"wrong-password-123","new_password":"another-pass-777"}'
check '現在のパスワードが違えば変更できない' 400 "$(api "$WORK/staff" PUT /api/account/password "$WRONG")"
OWN='{"current_password":"'"$STAFF_PW"'","new_password":"another-pass-777"}'
check '自分のパスワードを変更' 200 "$(api "$WORK/staff" PUT /api/account/password "$OWN")"
check '変更した本人のセッションは続く' 200 "$(curl -s -o /dev/null -w '%{http_code}' -b "$WORK/staff" "$BASE/api/ping")"
check '管理者がスタッフを無効化' 200 "$(api "$WORK/admin" PATCH "/api/admin/users/$STAFF_USER_ID" '{"active":false}')"
check '無効化されたスタッフのセッションは切れる' 401 "$(curl -s -o /dev/null -w '%{http_code}' -b "$WORK/staff" "$BASE/api/ping")"
check '無効化されたスタッフはログインできない' 401 "$(login "$WORK/staff2" staff "$STAFF_ID" another-pass-777)"

echo
if [ "$FAIL" -eq 0 ]; then echo 'すべて成功'; else echo "$FAIL 件失敗"; exit 1; fi
