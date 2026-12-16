<?php
// dist/pos/ の中身を埋め込んだインストーラー dist/install.php を作る（build-deploy.sh から呼ばれる）。
// 開くためのトークンは毎回新しく作り、ファイルにはそのハッシュだけを書く。

date_default_timezone_set('Asia/Tokyo');
$root = dirname(__DIR__);
$source = $root . '/dist/pos';

$files = [];
$iterator = new RecursiveIteratorIterator(new RecursiveDirectoryIterator($source, FilesystemIterator::SKIP_DOTS));
foreach ($iterator as $file) {
    $path = substr($file->getPathname(), strlen($source) + 1);
    $files[$path] = base64_encode(file_get_contents($file->getPathname()));
}
ksort($files);

$token = bin2hex(random_bytes(16));
$builtAt = date('Y-m-d H:i');
$template = file_get_contents($root . '/scripts/installer-template.php');
$installer = strtr($template, [
    '__TOKEN_HASH__' => hash('sha256', $token),
    '__BUILT_AT__' => $builtAt,
]);
$installer .= "\n" . chunk_split(base64_encode(json_encode($files, JSON_UNESCAPED_SLASHES)), 76, "\n");

file_put_contents($root . '/dist/install.php', $installer);

// 貸与先ごとのサブドメイン（例: shopname-pos-k7q2m9x4p1rd.example.com）。build-deploy.sh の引数で渡す
$host = getenv('RENTAL_HOST') ?: 'xxxx-pos-xxxxxx.example.com';
$folder = explode('.', $host)[0];
$url = "https://{$host}/install.php?token={$token}";
$guide = <<<TXT
貸与版レジ（{$host}）配置手順
作成: {$builtAt}

■ 事前準備（貸与先ごとに1回）
  1. ロリポップ「サブドメイン設定」で {$host} を追加し、公開フォルダを {$folder}/public にする
     （フォルダは貸与先ごとに分ける。他のサイトや他の貸与先と同じフォルダにしない）
  2. Cloudflare の DNS に A レコード（名前 {$folder}、ロリポップのサーバーの IP）を「DNSのみ（灰色）」で追加する
  3. 30分ほど待って、ロリポップで無料SSLを申請する
  4. 「SSL保護有効」になったら、Cloudflare の雲をオレンジ（プロキシ済み）にする

■ 配置
  1. pos フォルダの「中身」を、FTP でサーバーの {$folder}/ にアップロードする
     （.htaccess と .user.ini は隠しファイル。FTPソフトで隠しファイルを表示して、漏れがないか確認する）
  2. 下の URL をブラウザで開き、最初の管理者（ID・パスワード）を決めて「インストールする」を押す
  3. 完了すると install.php は自動で削除される。ログインして「アカウント」タブでスタッフを追加する

  {$url}

■ 更新するとき
  scripts/build-deploy.sh {$host} でビルドし直し、dist/install.php だけを {$folder}/public/ にアップロードして、
  新しい はじめに.txt の URL を開く（売上データ・メニュー・アカウント・設定は残る）。

■ 貸し出しが終わったら（notes/lolipop-security.md の「貸し出しの終了」も参照）
  1. 管理画面で売上 CSV を書き出して渡す
  2. data/app.db を FTP でダウンロードして保管し、サーバーからは {$folder}/ ごと削除する
  3. ロリポップのサブドメイン設定と Cloudflare の DNS レコードを削除する

■ 注意
  - この URL（トークン）はビルドのたびに変わり、ここ以外には記録されない。このファイルはアップロードしない
  - Cloudflare の SSL/TLS モードは「フル（厳格）」にする（「フレキシブル」だとインストーラーが止まる）
  - {$host} では、キャッシュルール・Rocket Loader・Email Obfuscation を使わない

TXT;
file_put_contents($root . '/dist/はじめに.txt', $guide);

echo 'dist/ を作成しました（' . count($files) . " ファイル + install.php）\n";
echo "手順と URL: dist/はじめに.txt\n";
