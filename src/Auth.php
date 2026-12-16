<?php

/**
 * 貸与版のログイン（ロール選択 + ID + パスワード）とセッション。
 * アカウントは users テーブル。最初の管理者はインストーラー（または設定の INITIAL_ADMIN_*）で作る。
 */
final class Auth
{
    public const ROLE_STAFF = 'staff';
    public const ROLE_ADMIN = 'admin';
    public const ROLES = [self::ROLE_STAFF, self::ROLE_ADMIN];

    private const IDLE_TIMEOUT_SECONDS = 12 * 60 * 60;
    private const LOCKOUT_MINUTES = 15;
    // 同じ IP・同じ ID での失敗と、同じ IP からの失敗（ID を変えながらの総当たり）の上限
    private const MAX_FAILED_PER_LOGIN_ID = 5;
    private const MAX_FAILED_PER_IP = 20;
    public const MIN_PASSWORD_LENGTH = 10;
    public const MAX_PASSWORD_LENGTH = 72; // password_hash（bcrypt）が扱える上限
    public const LOGIN_ID_PATTERN = '/^[A-Za-z0-9._-]{3,32}$/';

    private ?array $user = null;

    public function __construct(private PDO $pdo)
    {
    }

    /**
     * 有効な管理者がいなければ動かない（誰も管理できない状態で使い始めないため）。
     * 設定に INITIAL_ADMIN_LOGIN_ID / INITIAL_ADMIN_PASSWORD があれば、その管理者を作る（開発用）。
     * PASSWORD_RESET が '1' のときは、その ID の管理者のパスワードを設定の値に置き換える（復旧用）。
     */
    public function configurationError(): ?string
    {
        $loginId = (string) Config::get('INITIAL_ADMIN_LOGIN_ID');
        $password = (string) Config::get('INITIAL_ADMIN_PASSWORD');
        $hasAdmin = (int) $this->pdo->query("SELECT COUNT(*) FROM users WHERE role = 'admin' AND active = 1")->fetchColumn() > 0;

        if ($loginId !== '' && $password !== '' && (!$hasAdmin || Config::get('PASSWORD_RESET') === '1')) {
            $users = new UserService($this->pdo);
            $existing = $users->findByLoginId($loginId);
            if ($existing === null) {
                $users->createUser(['login_id' => $loginId, 'display_name' => '管理者', 'role' => self::ROLE_ADMIN, 'password' => $password]);
            } elseif (Config::get('PASSWORD_RESET') === '1' && !password_verify($password, $existing['password_hash'])) {
                $users->updateUser($existing['id'], ['password' => $password, 'active' => true, 'role' => self::ROLE_ADMIN], null);
            }
            $hasAdmin = true;
        }
        return $hasAdmin ? null : 'no active admin account (run the installer or set INITIAL_ADMIN_LOGIN_ID / INITIAL_ADMIN_PASSWORD)';
    }

    /**
     * 利用者のIPアドレスを返す。
     * Cloudflare などのプロキシを経由すると REMOTE_ADDR はプロキシのIPになるため、
     * 接続元が TRUSTED_PROXIES（カンマ区切りのCIDR）に含まれるときだけ CF-Connecting-IP を信用する。
     */
    public static function clientIp(): string
    {
        $remoteAddr = $_SERVER['REMOTE_ADDR'] ?? 'unknown';
        $forwarded = trim($_SERVER['HTTP_CF_CONNECTING_IP'] ?? '');
        if (
            $forwarded !== ''
            && filter_var($forwarded, FILTER_VALIDATE_IP) !== false
            && self::isTrustedProxy($remoteAddr)
        ) {
            return $forwarded;
        }
        return $remoteAddr;
    }

    private static function isTrustedProxy(string $ip): bool
    {
        foreach (explode(',', (string) Config::get('TRUSTED_PROXIES')) as $cidr) {
            $cidr = trim($cidr);
            if ($cidr !== '' && self::ipInCidr($ip, $cidr)) {
                return true;
            }
        }
        return false;
    }

    private static function ipInCidr(string $ip, string $cidr): bool
    {
        [$subnet, $bits] = array_pad(explode('/', $cidr, 2), 2, null);
        $ipBin = @inet_pton($ip);
        $subnetBin = @inet_pton($subnet);
        if ($ipBin === false || $subnetBin === false || strlen($ipBin) !== strlen($subnetBin)) {
            return false;
        }
        $maxBits = strlen($ipBin) * 8;
        $bits = $bits === null ? $maxBits : (int) $bits;
        if ($bits < 0 || $bits > $maxBits) {
            return false;
        }

        $fullBytes = intdiv($bits, 8);
        if (substr($ipBin, 0, $fullBytes) !== substr($subnetBin, 0, $fullBytes)) {
            return false;
        }
        $remainingBits = $bits % 8;
        if ($remainingBits === 0) {
            return true;
        }
        $mask = (0xFF << (8 - $remainingBits)) & 0xFF;
        return (ord($ipBin[$fullBytes]) & $mask) === (ord($subnetBin[$fullBytes]) & $mask);
    }

    public function startSession(): void
    {
        if (session_status() === PHP_SESSION_ACTIVE) {
            return;
        }
        ini_set('session.use_strict_mode', '1');
        ini_set('session.use_only_cookies', '1');
        ini_set('session.gc_maxlifetime', (string) self::IDLE_TIMEOUT_SECONDS);
        // 共用サーバーの /tmp などを使わず、アプリの data/ の中（ブラウザから読めない場所）に置く
        $sessionDir = Config::get('SESSION_DIR') ?: dirname(__DIR__) . '/data/sessions';
        if ((is_dir($sessionDir) || @mkdir($sessionDir, 0700, true)) && is_writable($sessionDir)) {
            session_save_path($sessionDir);
            ini_set('session.gc_probability', '1');
            ini_set('session.gc_divisor', '100');
        }
        // もとの版（CHECKORDER_SESSID）と同じブラウザで使っても混ざらないよう、別の名前にする
        session_name('RENTAL_POS_SESSID');
        session_set_cookie_params([
            'lifetime' => 0,
            'path' => '/',
            'secure' => Config::get('COOKIE_SECURE') === '1',
            'httponly' => true,
            'samesite' => 'Strict',
        ]);
        session_start();

        $lastActivity = $_SESSION['last_activity'] ?? null;
        $idleTimedOut = $lastActivity !== null && time() - $lastActivity > self::IDLE_TIMEOUT_SECONDS;

        // アカウントが無効になった・役割やパスワードが変わったら、そのセッションは使えなくする
        $invalid = false;
        if (isset($_SESSION['user_id'])) {
            $user = (new UserService($this->pdo))->getUserRow((int) $_SESSION['user_id']);
            $invalid = $user === null
                || !$user['active']
                || $user['role'] !== ($_SESSION['role'] ?? null)
                || !hash_equals($user['version'], (string) ($_SESSION['credential_version'] ?? ''));
            if (!$invalid) {
                $this->user = $user;
            }
        }
        if ($idleTimedOut || $invalid) {
            $this->logout();
            session_start();
        }
        if (isset($_SESSION['user_id'])) {
            $_SESSION['last_activity'] = time();
        }
    }

    public function role(): ?string
    {
        return $this->user === null ? null : $this->user['role'];
    }

    public function isAdmin(): bool
    {
        return $this->role() === self::ROLE_ADMIN;
    }

    public function userId(): ?int
    {
        return $this->user === null ? null : (int) $this->user['id'];
    }

    /**
     * @return array{id: int, login_id: string, display_name: string, role: string}|null
     */
    public function user(): ?array
    {
        if ($this->user === null) {
            return null;
        }
        return [
            'id' => (int) $this->user['id'],
            'login_id' => $this->user['login_id'],
            'display_name' => $this->user['display_name'],
            'role' => $this->user['role'],
        ];
    }

    public function csrfToken(): ?string
    {
        return $_SESSION['csrf_token'] ?? null;
    }

    public function isValidCsrfToken(?string $token): bool
    {
        $expected = $this->csrfToken();
        return $expected !== null && is_string($token) && hash_equals($expected, $token);
    }

    public function isLockedOut(string $ip, string $loginId): bool
    {
        $since = '-' . self::LOCKOUT_MINUTES . ' minutes';
        $stmt = $this->pdo->prepare(
            "SELECT
               SUM(login_id = ? COLLATE NOCASE),
               COUNT(*)
             FROM login_attempts
             WHERE ip = ? AND attempted_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', ?)"
        );
        $stmt->execute([$loginId, $ip, $since]);
        [$perLoginId, $perIp] = $stmt->fetch(PDO::FETCH_NUM);
        return (int) $perLoginId >= self::MAX_FAILED_PER_LOGIN_ID || (int) $perIp >= self::MAX_FAILED_PER_IP;
    }

    /**
     * ロール・ID・パスワードがすべて合えばログインして true。どれが違っても同じ扱い（どこが違うかは返さない）
     */
    public function attemptLogin(string $role, string $loginId, string $password, string $ip): bool
    {
        $users = new UserService($this->pdo);
        $user = preg_match(self::LOGIN_ID_PATTERN, $loginId) ? $users->findByLoginId($loginId) : null;

        // ID が存在しないときも同じだけ時間をかける（ID の有無を応答時間から推測させない）
        $hash = $user['password_hash'] ?? '$2y$12$d7Kq0Hl8cjd3m.Tsf7nIr.7tLJCd9OgDXVVTdfWBs8mW9l4Hhh.4C';
        $passwordOk = password_verify($password, $hash);

        if ($user === null || !$passwordOk || !$user['active'] || $user['role'] !== $role) {
            $this->recordFailedAttempt($ip, $role, $loginId);
            return false;
        }

        $this->pdo->prepare('DELETE FROM login_attempts WHERE ip = ? AND login_id = ? COLLATE NOCASE')->execute([$ip, $loginId]);
        $this->pdo->prepare("UPDATE users SET last_login_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?")
            ->execute([$user['id']]);
        if (password_needs_rehash($user['password_hash'], PASSWORD_DEFAULT)) {
            $users->updateUser((int) $user['id'], ['password' => $password], null);
            $user = $users->getUserRow((int) $user['id']);
        }

        session_regenerate_id(true);
        $_SESSION = [
            'user_id' => (int) $user['id'],
            'role' => $user['role'],
            'csrf_token' => bin2hex(random_bytes(32)),
            'last_activity' => time(),
            'credential_version' => $user['version'],
        ];
        $this->user = $user;
        return true;
    }

    /**
     * ログイン中の本人のパスワードを確かめる（パスワード変更の前の再確認用）。失敗はログイン失敗として数える
     */
    public function verifyCurrentPassword(string $password, string $ip): bool
    {
        if ($this->user !== null && password_verify($password, $this->user['password_hash'])) {
            return true;
        }
        $this->recordFailedAttempt($ip, (string) $this->role(), (string) ($this->user['login_id'] ?? ''));
        return false;
    }

    /**
     * 自分のパスワードを変えたあと、このセッションだけは続けて使えるようにする
     */
    public function refreshOwnCredential(): void
    {
        $user = (new UserService($this->pdo))->getUserRow((int) $this->userId());
        if ($user !== null) {
            $this->user = $user;
            $_SESSION['credential_version'] = $user['version'];
        }
    }

    private function recordFailedAttempt(string $ip, string $role, string $loginId): void
    {
        $this->pdo->prepare('INSERT INTO login_attempts (ip, role, login_id) VALUES (?, ?, ?)')
            ->execute([$ip, $role, mb_substr($loginId, 0, 64)]);
        $this->pdo->exec(
            "DELETE FROM login_attempts WHERE attempted_at < strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-1 day')"
        );
    }

    public function logout(): void
    {
        $this->user = null;
        $_SESSION = [];
        if (session_status() === PHP_SESSION_ACTIVE) {
            $params = session_get_cookie_params();
            setcookie(session_name(), '', [
                'expires' => time() - 3600,
                'path' => $params['path'],
                'secure' => $params['secure'],
                'httponly' => $params['httponly'],
                'samesite' => $params['samesite'],
            ]);
            session_destroy();
        }
    }
}
