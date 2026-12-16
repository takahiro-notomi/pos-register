<?php
// 貸与版レジのインストーラー（scripts/build-deploy.sh が作る）。
// pos/public/install.php としてアップロードし、ビルド時に表示された URL（?token=...）をブラウザで開く。
// アプリのファイル一式はこのファイルの末尾に埋め込まれている。完了すると自分自身を削除する。

ini_set('display_errors', '0');
header('Content-Type: text/html; charset=utf-8');
header('Cache-Control: no-store');
header('X-Robots-Tag: noindex');
header('Referrer-Policy: no-referrer');

const TOKEN_HASH = '__TOKEN_HASH__';
const BUILT_AT = '__BUILT_AT__';

$root = dirname(__DIR__);
$token = (string) ($_POST['token'] ?? $_GET['token'] ?? '');

// トークンがなければ、インストーラーがあることも知らせない
if (!hash_equals(TOKEN_HASH, hash('sha256', $token))) {
    http_response_code(404);
    exit;
}

function h(string $s): string
{
    return htmlspecialchars($s, ENT_QUOTES, 'UTF-8');
}

function load_payload(): array
{
    $data = file_get_contents(__FILE__, false, null, __COMPILER_HALT_OFFSET__);
    $files = json_decode(base64_decode(trim($data)), true);
    if (!is_array($files)) {
        throw new RuntimeException('埋め込まれたファイルを読めませんでした（アップロード時に壊れた可能性があります。FTP はバイナリモードで送ってください）');
    }
    return $files;
}

// DB がない、または有効な管理者がまだいなければ新規インストール。
// （インストール前にページを開くと空の DB だけができるので、ファイルの有無では判定しない）
function needs_initial_setup(string $db): bool
{
    if (!is_file($db)) {
        return true;
    }
    try {
        $pdo = new PDO('sqlite:' . $db);
        return (int) $pdo->query("SELECT COUNT(*) FROM users WHERE role = 'admin' AND active = 1")->fetchColumn() === 0;
    } catch (Throwable) {
        return true;
    }
}

$isFreshInstall = needs_initial_setup($root . '/data/app.db');
$checks = [
    'PHP 8.1 以上（' . PHP_VERSION . '）' => PHP_VERSION_ID >= 80100,
    'SQLite（pdo_sqlite）' => extension_loaded('pdo_sqlite'),
    'pos/ フォルダに書き込める' => is_writable($root),
    'HTTPS で開いている' => ($_SERVER['HTTPS'] ?? '') === 'on' || ($_SERVER['SERVER_PORT'] ?? '') === '443',
    'このファイルが pos/public/ にある' => basename(__DIR__) === 'public',
];
$canInstall = !in_array(false, $checks, true);

$errors = [];
$done = false;

if ($_SERVER['REQUEST_METHOD'] === 'POST' && $canInstall) {
    $adminLoginId = trim((string) ($_POST['admin_login_id'] ?? ''));
    $adminName = trim((string) ($_POST['admin_display_name'] ?? ''));
    $admin = (string) ($_POST['admin_password'] ?? '');
    if ($isFreshInstall) {
        if (!preg_match('/^[A-Za-z0-9._-]{3,32}$/', $adminLoginId)) {
            $errors[] = '管理者の ID は半角英数字と . _ - で3〜32文字にしてください';
        }
        if (strlen($admin) < 10 || strlen($admin) > 72) {
            $errors[] = '管理者のパスワードは10〜72文字（半角）にしてください';
        }
        if ($admin !== ($_POST['admin_password_confirm'] ?? '')) {
            $errors[] = 'パスワードが確認用と一致しません';
        }
    }

    if (!$errors) {
        try {
            // 1) プログラムを書き出す（config/config.php と data/ の DB は含まれていないので上書きされない）
            foreach (load_payload() as $path => $content) {
                if (!preg_match('#^[A-Za-z0-9._/-]+$#', $path) || str_contains($path, '..')) {
                    throw new RuntimeException("不正なパス: {$path}");
                }
                $dest = $root . '/' . $path;
                if (!is_dir(dirname($dest)) && !mkdir(dirname($dest), 0755, true)) {
                    throw new RuntimeException("フォルダを作れませんでした: {$path}");
                }
                if ($dest === __FILE__) {
                    continue;
                }
                if (file_put_contents($dest, base64_decode($content), LOCK_EX) === false) {
                    throw new RuntimeException("書き込めませんでした: {$path}");
                }
                chmod($dest, 0644);
            }
            chmod($root . '/data', 0700);
            chmod($root . '/config', 0700);

            // 2) 設定ファイルがなければひな形から作る（パスワードは書かない）
            $config = $root . '/config/config.php';
            if (!is_file($config)) {
                copy($root . '/config/config.example.php', $config);
                chmod($config, 0600);
            }

            // 3) 初回は最初の管理者を作る（パスワードはハッシュにして DB に保存。設定ファイルには残さない）
            if ($isFreshInstall) {
                require $root . '/src/Config.php';
                require $root . '/src/Database.php';
                require $root . '/src/Auth.php';
                require $root . '/src/UserService.php';
                (new UserService(Database::get()))->createUser([
                    'login_id' => $adminLoginId,
                    'display_name' => $adminName !== '' ? $adminName : '管理者',
                    'role' => Auth::ROLE_ADMIN,
                    'password' => $admin,
                ]);
            }

            $done = true;
            $selfDeleted = @unlink(__FILE__);
        } catch (Throwable $e) {
            $errors[] = $e->getMessage();
        }
    }
}
?>
<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>貸与版レジ インストール</title>
<style>
  body { font-family: system-ui, sans-serif; max-width: 520px; margin: 32px auto; padding: 0 16px; color: #222; background: #fafafa; line-height: 1.6; }
  h1 { font-size: 22px; }
  .card { background: #fff; border: 1px solid #e2e2e2; border-radius: 12px; padding: 16px 20px; margin: 16px 0; }
  .ok { color: #1a7f37; } .ng { color: #c62828; font-weight: bold; }
  label { display: block; margin: 12px 0 4px; font-weight: bold; }
  input { width: 100%; box-sizing: border-box; padding: 10px; font-size: 16px; border: 1px solid #ccc; border-radius: 8px; }
  button { margin-top: 16px; padding: 12px 20px; font-size: 16px; border: 0; border-radius: 8px; background: #222; color: #fff; cursor: pointer; }
  .error { color: #c62828; }
  small { color: #666; }
</style>
</head>
<body>
<h1>貸与版レジ インストール</h1>
<small>パッケージ作成: <?= h(BUILT_AT) ?></small>

<?php if ($done): ?>
  <div class="card">
    <p class="ok"><strong>完了しました。</strong></p>
    <?php if (!$selfDeleted): ?>
      <p class="ng">install.php を自動で削除できませんでした。FTP で pos/public/install.php を必ず削除してください。</p>
    <?php else: ?>
      <p>install.php は削除しました。</p>
    <?php endif; ?>
    <p><a href="/login">ログイン画面を開く</a></p>
  </div>
<?php else: ?>
  <div class="card">
    <strong>サーバーの確認</strong>
    <ul>
      <?php foreach ($checks as $label => $ok): ?>
        <li class="<?= $ok ? 'ok' : 'ng' ?>"><?= $ok ? 'OK' : 'NG' ?>: <?= h($label) ?></li>
      <?php endforeach; ?>
    </ul>
    <?php if (!$canInstall): ?>
      <p class="ng">NG の項目を直してから、このページを開き直してください。</p>
    <?php endif; ?>
  </div>

  <?php foreach ($errors as $error): ?>
    <p class="error"><?= h($error) ?></p>
  <?php endforeach; ?>

  <?php if ($canInstall): ?>
    <form method="post" class="card">
      <input type="hidden" name="token" value="<?= h($token) ?>">
      <?php if ($isFreshInstall): ?>
        <strong>新規インストール</strong>
        <p><small>最初の管理者アカウントを作ります。パスワードはハッシュにして DB に保存します（設定ファイルには残りません）。スタッフのアカウントは、ログイン後に管理画面の「アカウント」タブで追加します。</small></p>
        <label>管理者の ID（半角英数字と . _ -、3〜32文字）</label>
        <input type="text" name="admin_login_id" minlength="3" maxlength="32" autocomplete="username" autocapitalize="off" spellcheck="false" required>
        <label>表示名（例: 店長）</label>
        <input type="text" name="admin_display_name" maxlength="20">
        <label>管理者のパスワード（10文字以上、ID を含めない）</label>
        <input type="password" name="admin_password" minlength="10" maxlength="72" autocomplete="new-password" required>
        <label>管理者のパスワード（確認）</label>
        <input type="password" name="admin_password_confirm" minlength="10" maxlength="72" autocomplete="new-password" required>
        <button type="submit">インストールする</button>
      <?php else: ?>
        <strong>更新</strong>
        <p>プログラムだけを新しくします。売上データ・メニュー・アカウント・設定はそのまま残ります。</p>
        <button type="submit">更新する</button>
      <?php endif; ?>
    </form>
  <?php endif; ?>
<?php endif; ?>
</body>
</html>
<?php __halt_compiler();
