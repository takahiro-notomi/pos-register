<?php

// すべてのリクエストの入口。
//   Apache（ロリポップなど）: public/.htaccess が、実在しないパスをこのファイルに回す
//   PHP組み込みサーバー（手元の確認用）: php -S ... -t public public/index.php でルータースクリプトとして使う

// 共用サーバーでは php.ini を用意できないことがあるため、エラーの詳細を画面に出さないようここでも止める
ini_set('display_errors', '0');

$appRoot = dirname(__DIR__);
$uri = urldecode(parse_url($_SERVER['REQUEST_URI'], PHP_URL_PATH));

// 組み込みサーバーでは、実在する静的ファイル（css/js）をそのまま配信させる。Apache では Apache が直接返す
if (PHP_SAPI === 'cli-server') {
    $staticPath = realpath(__DIR__ . $uri);
    if (
        $uri !== '/'
        && $staticPath !== false
        && str_starts_with($staticPath, __DIR__ . DIRECTORY_SEPARATOR)
        && is_file($staticPath)
        && strtolower(pathinfo($staticPath, PATHINFO_EXTENSION)) !== 'php'
    ) {
        return false;
    }
}

require $appRoot . '/src/Config.php';
require $appRoot . '/src/Database.php';
require $appRoot . '/src/MenuService.php';
require $appRoot . '/src/OrderService.php';
require $appRoot . '/src/SalesService.php';
require $appRoot . '/src/IssueService.php';
require $appRoot . '/src/UserService.php';
require $appRoot . '/src/Auth.php';

function send_security_headers(): void
{
    header_remove('X-Powered-By');
    header(
        "Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self'; "
        . "img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'"
    );
    header('X-Content-Type-Options: nosniff');
    header('X-Frame-Options: DENY');
    header('Referrer-Policy: no-referrer');
    header('Permissions-Policy: camera=(), microphone=(), geolocation=(), payment=(), usb=()');
    // 検索エンジンに載せない（ドメインを広めない）
    header('X-Robots-Tag: noindex, nofollow, noarchive');
    if (Config::get('COOKIE_SECURE') === '1') {
        header('Strict-Transport-Security: max-age=31536000');
    }
}

function respond_json(int $status, $data): void
{
    http_response_code($status);
    header('Content-Type: application/json; charset=utf-8');
    header('Cache-Control: no-store');
    echo json_encode($data, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
    exit;
}

/**
 * HTML はログイン確認を通すため、公開フォルダの外（pages/）に置いてここからだけ返す
 */
function serve_page(string $file): void
{
    header('Content-Type: text/html; charset=utf-8');
    header('Cache-Control: no-store');
    readfile(dirname(__DIR__) . '/pages/' . $file);
    exit;
}

function redirect(string $location): void
{
    header('Location: ' . $location, true, 302);
    exit;
}

function read_json_body(): array
{
    $input = json_decode(file_get_contents('php://input'), true);
    return is_array($input) ? $input : [];
}

/**
 * 他サイトから送られたリクエストを弾く。
 * text/plain などプリフライト不要の形式は受け付けず、Origin があれば自ホストと一致することを求める。
 */
function reject_cross_site_request(): void
{
    $contentType = strtolower(trim(explode(';', $_SERVER['CONTENT_TYPE'] ?? '')[0]));
    if ($contentType !== 'application/json') {
        respond_json(415, ['error' => 'Content-Type must be application/json']);
    }

    $origin = $_SERVER['HTTP_ORIGIN'] ?? null;
    if ($origin !== null) {
        $originHost = parse_url($origin, PHP_URL_HOST);
        $originPort = parse_url($origin, PHP_URL_PORT);
        $originAuthority = $originHost === null ? null : $originHost . ($originPort ? ":{$originPort}" : '');
        if ($originAuthority === null || !hash_equals(strtolower($_SERVER['HTTP_HOST'] ?? ''), strtolower($originAuthority))) {
            respond_json(403, ['error' => 'cross-origin request rejected']);
        }
    }
}

send_security_headers();

try {
    $pdo = Database::get();
    $auth = new Auth($pdo);

    $configError = $auth->configurationError();
    if ($configError !== null) {
        error_log('[rental-pos] ' . $configError);
        respond_json(503, ['error' => 'server is not configured']);
    }

    $menuService = new MenuService($pdo);
    $orderService = new OrderService($pdo, $menuService);
    $salesService = new SalesService($orderService);
    $issueService = new IssueService($pdo, $orderService);

    $method = $_SERVER['REQUEST_METHOD'];
    $isApi = str_starts_with($uri, '/api/');
    $isMutating = in_array($method, ['POST', 'PUT', 'PATCH', 'DELETE'], true);

    $auth->startSession();

    if ($isApi && $isMutating) {
        reject_cross_site_request();
    }

    // --- ログイン関連（未ログインでも使えるルート） ---
    if ($uri === '/login' && $method === 'GET') {
        if ($auth->role() !== null) {
            redirect($auth->isAdmin() ? '/admin' : '/register');
        }
        serve_page('login.html');
    }

    if ($uri === '/api/login' && $method === 'POST') {
        $input = read_json_body();
        $role = is_string($input['role'] ?? null) ? $input['role'] : '';
        $loginId = is_string($input['login_id'] ?? null) ? trim($input['login_id']) : '';
        $password = is_string($input['password'] ?? null) ? $input['password'] : '';
        $ip = Auth::clientIp();

        if (!in_array($role, Auth::ROLES, true) || $loginId === '' || strlen($loginId) > 64) {
            respond_json(400, ['error' => '役割・ID・パスワードを入力してください']);
        }
        if ($auth->isLockedOut($ip, $loginId)) {
            respond_json(429, ['error' => 'ログインの失敗が続いたため、しばらく時間をおいてから再度お試しください']);
        }
        // 役割・ID・パスワードのどれが違っても同じメッセージにする
        if (!$auth->attemptLogin($role, $loginId, $password, $ip)) {
            respond_json(401, ['error' => '役割・ID・パスワードのいずれかが正しくありません']);
        }
        respond_json(200, ['role' => $auth->role()]);
    }

    // --- ここから先はログイン必須 ---
    if ($auth->role() === null) {
        if ($isApi) {
            respond_json(401, ['error' => 'login required']);
        }
        redirect('/login');
    }

    if ($isApi && $isMutating && !$auth->isValidCsrfToken($_SERVER['HTTP_X_CSRF_TOKEN'] ?? null)) {
        respond_json(403, ['error' => 'invalid CSRF token']);
    }

    if ($uri === '/api/logout' && $method === 'POST') {
        $auth->logout();
        respond_json(200, ['logged_out' => true]);
    }

    if ($uri === '/api/session' && $method === 'GET') {
        respond_json(200, ['role' => $auth->role(), 'csrf_token' => $auth->csrfToken(), 'user' => $auth->user()]);
    }

    // --- ページルート ---
    if ($uri === '/') {
        redirect($auth->isAdmin() ? '/admin' : '/register');
    }

    if ($uri === '/register') {
        serve_page('register.html');
    }

    if ($uri === '/admin') {
        if (!$auth->isAdmin()) {
            http_response_code(403);
            header('Content-Type: text/plain; charset=utf-8');
            echo "管理画面を開くには管理者としてログインしてください。\n/login からログインし直せます。\n";
            exit;
        }
        serve_page('admin.html');
    }

    // --- APIルート ---
    if ($uri === '/api/menu' && $method === 'GET') {
        respond_json(200, $menuService->listMenuItems());
    }

    if ($uri === '/api/orders' && $method === 'GET') {
        $statusParam = $_GET['status'] ?? null;
        $statuses = is_string($statusParam)
            ? array_values(array_filter(
                array_map('trim', explode(',', $statusParam)),
                fn ($s) => $s !== ''
            ))
            : null;
        respond_json(200, $orderService->listOrders($statuses));
    }

    // 端末ID（ブラウザごとに作るランダム値）。スタッフが「直前の会計」を修正できるかの判定に使う
    $deviceId = null;
    try {
        $deviceId = OrderService::validateToken($_SERVER['HTTP_X_DEVICE_ID'] ?? null, 'device id', true);
    } catch (InvalidArgumentException) {
        respond_json(400, ['error' => 'invalid device id']);
    }
    $currentUser = $auth->user();
    $actor = [
        'role' => $auth->role(),
        'device_id' => $deviceId,
        'user_id' => $currentUser['id'],
        'name' => $currentUser['display_name'] . '（' . $currentUser['login_id'] . '）',
    ];

    // スタッフが変更できるのは、自分が最後に作った会計だけ（それより前は問題報告で管理者へ）
    $requireOrderWriteAccess = function (int $id) use ($auth, $orderService): void {
        if (!$auth->isAdmin() && !$orderService->isLatestForUser($id, (int) $auth->userId())) {
            respond_json(403, ['error' => 'スタッフが修正・取消できるのは、自分の直前の会計だけです。問題報告で管理者に知らせてください']);
        }
    };

    // 自分のパスワードの変更（スタッフ・管理者とも）
    if ($uri === '/api/account/password' && $method === 'PUT') {
        $input = read_json_body();
        $ip = Auth::clientIp();
        $user = $auth->user();
        if ($auth->isLockedOut($ip, $user['login_id'])) {
            respond_json(429, ['error' => '失敗が続いたため、しばらく時間をおいてから再度お試しください']);
        }
        // 401 はフロントがログイン画面へ飛ばすので、入力ミスとして 400 で返す
        if (!$auth->verifyCurrentPassword(is_string($input['current_password'] ?? null) ? $input['current_password'] : '', $ip)) {
            respond_json(400, ['error' => '現在のパスワードが正しくありません']);
        }
        try {
            (new UserService($pdo))->updateUser($user['id'], ['password' => $input['new_password'] ?? null], $user['id']);
        } catch (InvalidArgumentException $e) {
            respond_json(400, ['error' => $e->getMessage()]);
        }
        $auth->refreshOwnCredential();
        respond_json(200, ['changed' => true]);
    }

    if ($uri === '/api/ping' && $method === 'GET') {
        respond_json(200, ['ok' => true, 'role' => $auth->role()]);
    }

    if ($uri === '/api/orders' && $method === 'POST') {
        try {
            $result = $orderService->createOrder(read_json_body(), $actor);
        } catch (InvalidArgumentException $e) {
            respond_json(400, ['error' => $e->getMessage()]);
        }
        $order = $result['order'];
        if ($result['price_mismatches']) {
            $lines = array_map(
                fn ($m) => "・{$m['name']}: 会計時 ¥{$m['sent']} / メニュー ¥{$m['menu']}",
                $result['price_mismatches']
            );
            $issueService->createSystemReport(
                $order['id'],
                "オフライン中の会計で、単価がメニューと違います（会計時の単価で記録しました）。\n" . implode("\n", $lines)
            );
            $order = $orderService->getOrder($order['id']);
        }
        respond_json($result['created'] ? 201 : 200, $order);
    }

    $orderRoutes = [
        ['PUT', '#^/api/orders/(\d+)$#', function ($id) use ($orderService, $actor, $requireOrderWriteAccess) {
            $id = (int) $id;
            $input = read_json_body();
            $reason = $input['reason'] ?? OrderService::REASON_EDIT;
            if ($orderService->getOrder($id) === null) {
                respond_json(404, ['error' => 'order not found']);
            }
            $requireOrderWriteAccess($id);
            respond_json(200, $orderService->updateOrder($id, $input, $actor, is_string($reason) ? $reason : ''));
        }],
        ['PATCH', '#^/api/orders/(\d+)/cancel$#', function ($id) use ($orderService, $actor, $requireOrderWriteAccess) {
            $id = (int) $id;
            if ($orderService->getOrder($id) === null) {
                respond_json(404, ['error' => 'order not found']);
            }
            $requireOrderWriteAccess($id);
            respond_json(200, $orderService->cancelOrder($id, $actor, read_json_body()['revision'] ?? null));
        }],
        ['PATCH', '#^/api/orders/(\d+)/bookmark$#', function ($id) use ($orderService) {
            $order = $orderService->setBookmark((int) $id, read_json_body()['bookmarked'] ?? null);
            if ($order === null) {
                respond_json(404, ['error' => 'order not found']);
            }
            respond_json(200, $order);
        }],
        ['GET', '#^/api/orders/(\d+)/revisions$#', function ($id) use ($orderService) {
            respond_json(200, $orderService->listRevisions((int) $id));
        }],
        ['GET', '#^/api/issues$#', function () use ($issueService) {
            $status = $_GET['status'] ?? null;
            $orderId = $_GET['order_id'] ?? null;
            respond_json(200, $issueService->listIssues(
                is_string($status) && $status !== '' ? $status : null,
                is_string($orderId) && ctype_digit($orderId) ? (int) $orderId : null
            ));
        }],
        ['POST', '#^/api/issues$#', function () use ($issueService, $actor) {
            respond_json(201, $issueService->createIssue(read_json_body(), $actor));
        }],
        ['GET', '#^/api/issues/(\d+)$#', function ($id) use ($issueService) {
            $issue = $issueService->getIssue((int) $id);
            if ($issue === null) {
                respond_json(404, ['error' => 'issue not found']);
            }
            respond_json(200, $issue);
        }],
        ['POST', '#^/api/issues/(\d+)/comments$#', function ($id) use ($issueService, $actor) {
            $issue = $issueService->addComment((int) $id, read_json_body(), $actor);
            if ($issue === null) {
                respond_json(404, ['error' => 'issue not found']);
            }
            respond_json(201, $issue);
        }],
        ['PATCH', '#^/api/issues/(\d+)$#', function ($id) use ($issueService, $auth) {
            if (!$auth->isAdmin()) {
                respond_json(403, ['error' => '解決・再開は管理者だけができます']);
            }
            $issue = $issueService->setStatus((int) $id, read_json_body()['status'] ?? null);
            if ($issue === null) {
                respond_json(404, ['error' => 'issue not found']);
            }
            respond_json(200, $issue);
        }],
    ];

    foreach ($orderRoutes as [$routeMethod, $pattern, $handler]) {
        if ($method === $routeMethod && preg_match($pattern, $uri, $m)) {
            try {
                $handler(...array_slice($m, 1));
            } catch (OrderConflictException $e) {
                respond_json(409, ['error' => $e->getMessage()]);
            } catch (InvalidArgumentException $e) {
                respond_json(400, ['error' => $e->getMessage()]);
            }
        }
    }

    // --- 管理画面APIルート（管理者のみ） ---
    if (str_starts_with($uri, '/api/admin/') && !$auth->isAdmin()) {
        respond_json(403, ['error' => 'admin only']);
    }

    $adminRoutes = [
        ['GET', '#^/api/admin/users$#', function () use ($pdo) {
            respond_json(200, (new UserService($pdo))->listUsers());
        }],
        ['POST', '#^/api/admin/users$#', function () use ($pdo) {
            try {
                respond_json(201, (new UserService($pdo))->createUser(read_json_body()));
            } catch (InvalidArgumentException $e) {
                respond_json(400, ['error' => $e->getMessage()]);
            }
        }],
        ['PATCH', '#^/api/admin/users/(\d+)$#', function ($id) use ($pdo, $auth) {
            $input = read_json_body();
            // 他の人のパスワードを変えるときは、管理者本人のパスワードで確かめる
            if (array_key_exists('password', $input)) {
                $ip = Auth::clientIp();
                if (!$auth->verifyCurrentPassword(is_string($input['current_password'] ?? null) ? $input['current_password'] : '', $ip)) {
                    respond_json(400, ['error' => 'あなた（管理者）の現在のパスワードが正しくありません']);
                }
            }
            unset($input['current_password']);
            try {
                $user = (new UserService($pdo))->updateUser((int) $id, $input, $auth->userId());
            } catch (InvalidArgumentException $e) {
                respond_json(400, ['error' => $e->getMessage()]);
            }
            if ($user === null) {
                respond_json(404, ['error' => 'user not found']);
            }
            if ((int) $id === $auth->userId()) {
                $auth->refreshOwnCredential();
            }
            respond_json(200, $user);
        }],
        ['POST', '#^/api/admin/menu$#', function () use ($menuService) {
            try {
                respond_json(201, $menuService->createMenuItem(read_json_body()));
            } catch (InvalidArgumentException $e) {
                respond_json(400, ['error' => $e->getMessage()]);
            }
        }],
        ['PATCH', '#^/api/admin/menu/(\d+)$#', function ($id) use ($menuService) {
            try {
                $item = $menuService->updateMenuItem((int) $id, read_json_body());
            } catch (InvalidArgumentException $e) {
                respond_json(400, ['error' => $e->getMessage()]);
            }
            if ($item === null) {
                respond_json(404, ['error' => 'menu item not found']);
            }
            respond_json(200, $item);
        }],
        ['DELETE', '#^/api/admin/menu/(\d+)$#', function ($id) use ($menuService) {
            try {
                $deleted = $menuService->deleteMenuItem((int) $id);
            } catch (InvalidArgumentException $e) {
                respond_json(400, ['error' => $e->getMessage()]);
            }
            if (!$deleted) {
                respond_json(404, ['error' => 'menu item not found']);
            }
            respond_json(200, ['deleted' => true, 'id' => (int) $id]);
        }],
        ['GET', '#^/api/admin/sales$#', function () use ($salesService) {
            try {
                respond_json(200, $salesService->getSummary((string) ($_GET['from'] ?? ''), (string) ($_GET['to'] ?? '')));
            } catch (InvalidArgumentException $e) {
                respond_json(400, ['error' => $e->getMessage()]);
            }
        }],
        ['GET', '#^/api/admin/sales/export\.csv$#', function () use ($salesService) {
            try {
                header('Cache-Control: no-store');
                $salesService->streamCsv((string) ($_GET['from'] ?? ''), (string) ($_GET['to'] ?? ''));
            } catch (InvalidArgumentException $e) {
                respond_json(400, ['error' => $e->getMessage()]);
            }
            exit;
        }],
    ];

    foreach ($adminRoutes as [$routeMethod, $pattern, $handler]) {
        if ($method === $routeMethod && preg_match($pattern, $uri, $m)) {
            $handler(...array_slice($m, 1));
        }
    }

    respond_json(404, ['error' => 'not found']);
} catch (Throwable $e) {
    // 詳細はサーバーのログにだけ残し、クライアントには汎用メッセージを返す
    error_log('[rental-pos] ' . $e);
    if (!headers_sent()) {
        respond_json(500, ['error' => 'internal server error']);
    }
    exit;
}
