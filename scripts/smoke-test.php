<?php
// 貸与版のサーバー側の動作確認（一時 DB を使う）
//   php scripts/smoke-test.php

$root = dirname(__DIR__);
$dbPath = sys_get_temp_dir() . '/rental-pos-smoke-' . bin2hex(random_bytes(4)) . '.db';
putenv("DB_PATH={$dbPath}");
putenv('POS_CONFIG_FILE=/nonexistent');

$failures = 0;
function check(string $label, bool $ok): void
{
    global $failures;
    echo ($ok ? '  ok   ' : '  FAIL ') . $label . "\n";
    if (!$ok) {
        $failures++;
    }
}
function expect_exception(string $label, string $class, callable $fn): void
{
    try {
        $fn();
        check($label, false);
    } catch (Throwable $e) {
        check($label . ' (' . $e->getMessage() . ')', $e instanceof $class);
    }
}

foreach (['Config', 'Database', 'Auth', 'UserService', 'MenuService', 'OrderService', 'IssueService'] as $class) {
    require $root . "/src/{$class}.php";
}

echo "DB\n";
$pdo = Database::get();
check('user_version が 3', (int) $pdo->query('PRAGMA user_version')->fetchColumn() === 3);
$auth = new Auth($pdo);
check('管理者がいないと動かない', $auth->configurationError() !== null);

echo "アカウント\n";
$users = new UserService($pdo);
$admin = $users->createUser(['login_id' => 'owner', 'display_name' => '店長', 'role' => 'admin', 'password' => 'correct-horse-1']);
check('管理者を作れる', $admin['role'] === 'admin' && !isset($admin['password_hash']));
check('管理者がいれば動く', $auth->configurationError() === null);
$staff = $users->createUser(['login_id' => 'taro', 'display_name' => '太郎', 'role' => 'staff', 'password' => 'battery-staple-2']);
$staff2 = $users->createUser(['login_id' => 'hanako', 'display_name' => '花子', 'role' => 'staff', 'password' => 'battery-staple-3']);
expect_exception('同じ ID（大文字小文字違い）は作れない', InvalidArgumentException::class, fn () => $users->createUser(['login_id' => 'TARO', 'display_name' => 'x', 'role' => 'staff', 'password' => 'battery-staple-9']));
expect_exception('短いパスワードは拒否', InvalidArgumentException::class, fn () => $users->createUser(['login_id' => 'jiro', 'display_name' => 'x', 'role' => 'staff', 'password' => 'short']));
expect_exception('ID を含むパスワードは拒否', InvalidArgumentException::class, fn () => $users->createUser(['login_id' => 'jiro', 'display_name' => 'x', 'role' => 'staff', 'password' => 'jiro-12345678']));
expect_exception('使えない文字の ID は拒否', InvalidArgumentException::class, fn () => $users->createUser(['login_id' => 'ji ro', 'display_name' => 'x', 'role' => 'staff', 'password' => 'battery-staple-9']));
expect_exception('自分を無効にできない', InvalidArgumentException::class, fn () => $users->updateUser($admin['id'], ['active' => false], $admin['id']));
expect_exception('最後の管理者をスタッフにできない', InvalidArgumentException::class, fn () => $users->updateUser($admin['id'], ['role' => 'staff'], null));
$before = $users->getUserRow($staff['id'])['version'];
$users->updateUser($staff['id'], ['password' => 'new-password-42'], $admin['id']);
check('パスワード変更で version が変わる（ログイン中の端末が切れる）', $users->getUserRow($staff['id'])['version'] !== $before);
check('新しいパスワードで照合できる', password_verify('new-password-42', $users->getUserRow($staff['id'])['password_hash']));

echo "ログインのロック\n";
for ($i = 0; $i < 5; $i++) {
    $pdo->prepare('INSERT INTO login_attempts (ip, role, login_id) VALUES (?, ?, ?)')->execute(['198.51.100.1', 'staff', 'taro']);
}
check('同じ IP・同じ ID で5回失敗するとロック', $auth->isLockedOut('198.51.100.1', 'TARO'));
check('別の ID はまだロックされない', !$auth->isLockedOut('198.51.100.1', 'hanako'));
for ($i = 0; $i < 15; $i++) {
    $pdo->prepare('INSERT INTO login_attempts (ip, role, login_id) VALUES (?, ?, ?)')->execute(['198.51.100.1', 'staff', "guess{$i}"]);
}
check('同じ IP から ID を変えて20回失敗するとロック', $auth->isLockedOut('198.51.100.1', 'hanako'));

echo "会計（誰の会計か）\n";
$pdo->exec("INSERT INTO menu_items (name, price, category) VALUES ('唐揚げ', 500, 'フード')");
$menu = new MenuService($pdo);
$orders = new OrderService($pdo, $menu);
$issues = new IssueService($pdo, $orders);
$taro = ['role' => 'staff', 'device_id' => 'device-shared', 'user_id' => $staff['id'], 'name' => '太郎（taro）'];
$hanako = ['role' => 'staff', 'device_id' => 'device-shared', 'user_id' => $staff2['id'], 'name' => '花子（hanako）'];
$o1 = $orders->createOrder(['items' => [['menu_item_id' => 1, 'quantity' => 1]], 'received_amount' => 500], $taro)['order'];
$o2 = $orders->createOrder(['items' => [['menu_item_id' => 1, 'quantity' => 2]], 'received_amount' => 1000], $hanako)['order'];
check('会計に作った人が付く', $o1['created_user_id'] === $staff['id'] && $o1['created_by'] === '太郎');
check('同じ端末でも、太郎の直前は太郎の会計', $orders->isLatestForUser($o1['id'], $staff['id']));
check('花子からは太郎の会計は直前ではない', !$orders->isLatestForUser($o1['id'], $staff2['id']));
$orders->updateOrder($o2['id'], ['items' => [['menu_item_id' => 1, 'quantity' => 3]], 'received_amount' => 1500, 'revision' => 1], $hanako, OrderService::REASON_EDIT);
check('修正記録に名前が残る', $orders->listRevisions($o2['id'])[0]['actor_name'] === '花子（hanako）');
$issue = $issues->createIssue(['order_id' => $o1['id'], 'kind' => 'report', 'body' => '数量違い'], $hanako);
$issue = $issues->addComment($issue['id'], ['body' => '直しました'], ['role' => 'admin', 'user_id' => $admin['id'], 'name' => '店長（owner）']);
check('報告とコメントに名前が残る', $issue['author_name'] === '花子（hanako）' && $issue['comments'][0]['author_name'] === '店長（owner）');

@unlink($dbPath);
echo $failures === 0 ? "\nすべて成功\n" : "\n{$failures} 件失敗\n";
exit($failures === 0 ? 0 : 1);
