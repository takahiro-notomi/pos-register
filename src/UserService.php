<?php

/**
 * 貸与版のアカウント管理（管理者が スタッフ・管理者 を追加・無効化・パスワード再設定する）
 */
final class UserService
{
    private const MAX_DISPLAY_NAME_LENGTH = 20;

    public function __construct(private PDO $pdo)
    {
    }

    public function listUsers(): array
    {
        $rows = $this->pdo->query('SELECT * FROM users ORDER BY active DESC, role, login_id')->fetchAll();
        return array_map([self::class, 'publicView'], $rows);
    }

    public function getUserRow(int $id): ?array
    {
        $stmt = $this->pdo->prepare('SELECT * FROM users WHERE id = ?');
        $stmt->execute([$id]);
        $row = $stmt->fetch();
        return $row === false ? null : self::castRow($row);
    }

    public function findByLoginId(string $loginId): ?array
    {
        $stmt = $this->pdo->prepare('SELECT * FROM users WHERE login_id = ? COLLATE NOCASE');
        $stmt->execute([$loginId]);
        $row = $stmt->fetch();
        return $row === false ? null : self::castRow($row);
    }

    public function createUser(array $input): array
    {
        $loginId = self::validateLoginId($input['login_id'] ?? null);
        if ($this->findByLoginId($loginId) !== null) {
            throw new InvalidArgumentException('この ID はすでに使われています');
        }
        $role = self::validateRole($input['role'] ?? null);
        $displayName = self::validateDisplayName($input['display_name'] ?? $loginId);
        $password = self::validatePassword($input['password'] ?? null, $loginId);

        $this->pdo->prepare(
            'INSERT INTO users (login_id, display_name, role, password_hash, version) VALUES (?, ?, ?, ?, ?)'
        )->execute([$loginId, $displayName, $role, password_hash($password, PASSWORD_DEFAULT), bin2hex(random_bytes(16))]);
        return self::publicView($this->getUserRow((int) $this->pdo->lastInsertId()));
    }

    /**
     * 役割・表示名・有効/無効・パスワードを変える。
     * パスワード・役割・無効化を変えると version が変わり、その人のログイン中の端末はログアウトされる。
     * 最後の有効な管理者を無効化したり、スタッフにしたりはできない（誰も管理できなくなるため）。
     *
     * @param ?int $actingUserId 操作している管理者（自分自身を無効化・降格できないようにする）
     */
    public function updateUser(int $id, array $input, ?int $actingUserId): ?array
    {
        $user = $this->getUserRow($id);
        if ($user === null) {
            return null;
        }

        $fields = [];
        $params = [];
        $bumpVersion = false;

        if (array_key_exists('display_name', $input)) {
            $fields[] = 'display_name = ?';
            $params[] = self::validateDisplayName($input['display_name']);
        }
        if (array_key_exists('role', $input)) {
            $role = self::validateRole($input['role']);
            if ($role !== $user['role']) {
                if ($actingUserId === $id) {
                    throw new InvalidArgumentException('自分の役割は変えられません');
                }
                $fields[] = 'role = ?';
                $params[] = $role;
                $bumpVersion = true;
            }
        }
        if (array_key_exists('active', $input)) {
            if (!is_bool($input['active'])) {
                throw new InvalidArgumentException('active must be a boolean');
            }
            if (!$input['active'] && $actingUserId === $id) {
                throw new InvalidArgumentException('自分のアカウントは無効にできません');
            }
            if ($input['active'] !== $user['active']) {
                $fields[] = 'active = ?';
                $params[] = $input['active'] ? 1 : 0;
                $bumpVersion = true;
            }
        }
        if (array_key_exists('password', $input)) {
            $fields[] = 'password_hash = ?';
            $params[] = password_hash(self::validatePassword($input['password'], $user['login_id']), PASSWORD_DEFAULT);
            $bumpVersion = true;
        }
        if (count($fields) === 0) {
            return self::publicView($user);
        }
        if ($bumpVersion) {
            $fields[] = 'version = ?';
            $params[] = bin2hex(random_bytes(16));
        }
        $fields[] = "updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')";
        $params[] = $id;

        $this->pdo->beginTransaction();
        try {
            $this->pdo->prepare('UPDATE users SET ' . implode(', ', $fields) . ' WHERE id = ?')->execute($params);
            $admins = (int) $this->pdo->query("SELECT COUNT(*) FROM users WHERE role = 'admin' AND active = 1")->fetchColumn();
            if ($admins === 0) {
                throw new InvalidArgumentException('有効な管理者が1人もいなくなるため、変更できません');
            }
            $this->pdo->commit();
        } catch (Throwable $e) {
            $this->pdo->rollBack();
            throw $e;
        }
        return self::publicView($this->getUserRow($id));
    }

    private static function castRow(array $row): array
    {
        $row['id'] = (int) $row['id'];
        $row['active'] = (bool) $row['active'];
        return $row;
    }

    // パスワードのハッシュなどを外して返す
    private static function publicView(array $row): array
    {
        return [
            'id' => (int) $row['id'],
            'login_id' => $row['login_id'],
            'display_name' => $row['display_name'],
            'role' => $row['role'],
            'active' => (bool) $row['active'],
            'created_at' => $row['created_at'],
            'last_login_at' => $row['last_login_at'],
        ];
    }

    public static function validateLoginId($loginId): string
    {
        if (!is_string($loginId) || !preg_match(Auth::LOGIN_ID_PATTERN, $loginId)) {
            throw new InvalidArgumentException('ID は半角英数字と . _ - で3〜32文字にしてください');
        }
        return $loginId;
    }

    private static function validateRole($role): string
    {
        if (!in_array($role, Auth::ROLES, true)) {
            throw new InvalidArgumentException('役割は staff か admin です');
        }
        return $role;
    }

    private static function validateDisplayName($name): string
    {
        if (!is_string($name) || trim($name) === '') {
            throw new InvalidArgumentException('表示名を入力してください');
        }
        $name = trim($name);
        if (!mb_check_encoding($name, 'UTF-8') || preg_match('/\p{Cc}/u', $name) || mb_strlen($name) > self::MAX_DISPLAY_NAME_LENGTH) {
            throw new InvalidArgumentException('表示名は' . self::MAX_DISPLAY_NAME_LENGTH . '文字以内にしてください');
        }
        return $name;
    }

    public static function validatePassword($password, string $loginId): string
    {
        if (!is_string($password)) {
            throw new InvalidArgumentException('パスワードを入力してください');
        }
        $length = strlen($password);
        if ($length < Auth::MIN_PASSWORD_LENGTH || $length > Auth::MAX_PASSWORD_LENGTH) {
            throw new InvalidArgumentException(
                'パスワードは' . Auth::MIN_PASSWORD_LENGTH . '〜' . Auth::MAX_PASSWORD_LENGTH . '文字（半角）にしてください'
            );
        }
        if (stripos($password, $loginId) !== false) {
            throw new InvalidArgumentException('パスワードに ID を含めないでください');
        }
        return $password;
    }
}
