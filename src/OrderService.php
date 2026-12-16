<?php

final class OrderService
{
    private const MAX_ITEMS = 50;
    private const MAX_QUANTITY = 99;
    private const MAX_RECEIVED_AMOUNT = 1000000;
    private const MAX_UNIT_PRICE = 100000;
    // オフライン中の会計として受け付ける日時の幅（端末の時計のずれも考える）
    private const OFFLINE_MAX_AGE_SECONDS = 7 * 24 * 60 * 60;
    private const OFFLINE_MAX_FUTURE_SECONDS = 10 * 60;

    public const MODES = ['normal', 'pro'];
    public const REASON_IN_CHECKOUT = 'in_checkout';
    public const REASON_EDIT = 'edit';
    public const REASON_CANCEL = 'cancel';

    public function __construct(private PDO $pdo, private MenuService $menuService)
    {
    }

    public function listOrders(?array $statuses = null): array
    {
        if ($statuses !== null && count($statuses) > 0) {
            $placeholders = implode(',', array_fill(0, count($statuses), '?'));
            $stmt = $this->pdo->prepare(
                "SELECT * FROM orders WHERE status IN ($placeholders) ORDER BY created_at ASC, id ASC"
            );
            $stmt->execute($statuses);
        } else {
            $stmt = $this->pdo->query('SELECT * FROM orders ORDER BY created_at ASC, id ASC');
        }
        return $this->attachItems($stmt->fetchAll());
    }

    public function listOrdersByDateRange(string $from, string $to, ?array $statuses = null): array
    {
        if (!preg_match('/^\d{4}-\d{2}-\d{2}$/', $from) || !preg_match('/^\d{4}-\d{2}-\d{2}$/', $to)) {
            throw new InvalidArgumentException('from/to must be in YYYY-MM-DD format');
        }
        if ($from > $to) {
            throw new InvalidArgumentException('from must not be after to');
        }

        $sql = "SELECT * FROM orders WHERE date(created_at, '+9 hours') BETWEEN date(?) AND date(?)";
        $params = [$from, $to];
        if ($statuses !== null && count($statuses) > 0) {
            $placeholders = implode(',', array_fill(0, count($statuses), '?'));
            $sql .= " AND status IN ($placeholders)";
            $params = array_merge($params, $statuses);
        }
        $sql .= ' ORDER BY created_at ASC, id ASC';

        $stmt = $this->pdo->prepare($sql);
        $stmt->execute($params);
        return $this->attachItems($stmt->fetchAll());
    }

    public function getOrder(int $id): ?array
    {
        $stmt = $this->pdo->prepare('SELECT * FROM orders WHERE id = ?');
        $stmt->execute([$id]);
        $order = $stmt->fetch();
        if ($order === false) {
            return null;
        }
        return $this->attachItems([$order])[0];
    }

    private function getOrderByClientUuid(string $clientUuid): ?array
    {
        $stmt = $this->pdo->prepare('SELECT * FROM orders WHERE client_uuid = ?');
        $stmt->execute([$clientUuid]);
        $order = $stmt->fetch();
        return $order === false ? null : $this->attachItems([$order])[0];
    }

    private function attachItems(array $orders): array
    {
        if (count($orders) === 0) {
            return [];
        }

        $ids = array_map(fn ($o) => (int) $o['id'], $orders);
        $placeholders = implode(',', array_fill(0, count($ids), '?'));
        $stmt = $this->pdo->prepare(
            "SELECT oi.order_id, oi.menu_item_id, oi.quantity, mi.name, COALESCE(oi.unit_price, mi.price) AS price
             FROM order_items oi
             JOIN menu_items mi ON mi.id = oi.menu_item_id
             WHERE oi.order_id IN ($placeholders)
             ORDER BY oi.id"
        );
        $stmt->execute($ids);

        $itemsByOrder = [];
        foreach ($stmt->fetchAll() as $row) {
            $itemsByOrder[(int) $row['order_id']][] = [
                'menu_item_id' => (int) $row['menu_item_id'],
                'name' => $row['name'],
                'price' => (int) $row['price'],
                'quantity' => (int) $row['quantity'],
            ];
        }

        $stmt = $this->pdo->prepare(
            "SELECT order_id, COUNT(*) AS total, SUM(status = 'open') AS open
             FROM order_issues WHERE order_id IN ($placeholders) GROUP BY order_id"
        );
        $stmt->execute($ids);
        $issuesByOrder = [];
        foreach ($stmt->fetchAll() as $row) {
            $issuesByOrder[(int) $row['order_id']] = ['total' => (int) $row['total'], 'open' => (int) $row['open']];
        }

        // 会計した人の表示名（貸与版）
        $names = [];
        $userIds = array_values(array_unique(array_filter(array_map(fn ($o) => $o['created_user_id'], $orders))));
        if (count($userIds) > 0) {
            $stmt = $this->pdo->prepare(
                'SELECT id, display_name FROM users WHERE id IN (' . implode(',', array_fill(0, count($userIds), '?')) . ')'
            );
            $stmt->execute($userIds);
            foreach ($stmt->fetchAll() as $row) {
                $names[(int) $row['id']] = $row['display_name'];
            }
        }

        return array_map(function ($o) use ($itemsByOrder, $issuesByOrder, $names) {
            $id = (int) $o['id'];
            return [
                'id' => $id,
                'created_at' => $o['created_at'],
                'updated_at' => $o['updated_at'],
                'total' => (int) $o['total'],
                'received_amount' => (int) $o['received_amount'],
                'change_amount' => (int) $o['change_amount'],
                'status' => $o['status'],
                'mode' => $o['mode'],
                'device_id' => $o['device_id'],
                'created_user_id' => $o['created_user_id'] === null ? null : (int) $o['created_user_id'],
                'created_by' => $o['created_user_id'] === null ? null : ($names[(int) $o['created_user_id']] ?? null),
                'client_uuid' => $o['client_uuid'],
                'revision' => (int) $o['revision'],
                'bookmarked' => (bool) $o['bookmarked'],
                'offline' => (bool) $o['offline'],
                'items' => $itemsByOrder[$id] ?? [],
                'issues' => $issuesByOrder[$id] ?? ['total' => 0, 'open' => 0],
            ];
        }, $orders);
    }

    /**
     * 会計を作る。
     * - client_uuid が同じ会計がすでにあれば、作らずにそれを返す（オフラインからの再送で二重にならない）
     * - mode が pro のときは預り金を合計と同じにする（お釣りなし）
     * - offline が true のときは、端末で会計した時点の内容を優先する
     *   （品切れは確認しない。単価は送られた値を使い、メニューと違えば $priceMismatches に入れて返す）
     *
     * @param array{role: string, device_id: ?string, user_id: int, name: string} $actor
     * @return array{order: array, created: bool, price_mismatches: array}
     */
    public function createOrder(array $input, array $actor): array
    {
        $clientUuid = self::validateToken($input['client_uuid'] ?? null, 'client_uuid', true);
        if ($clientUuid !== null) {
            $existing = $this->getOrderByClientUuid($clientUuid);
            if ($existing !== null) {
                return ['order' => $existing, 'created' => false, 'price_mismatches' => []];
            }
        }

        $mode = $input['mode'] ?? 'normal';
        if (!in_array($mode, self::MODES, true)) {
            throw new InvalidArgumentException('mode must be normal or pro');
        }
        $offline = ($input['offline'] ?? false) === true;

        $priceMismatches = [];
        $resolved = $this->resolveItems($input['items'] ?? null, [], $offline, $priceMismatches);
        $total = self::sumTotal($resolved);
        $receivedAmount = $mode === 'pro' && !array_key_exists('received_amount', $input)
            ? $total
            : $this->validateReceived($input['received_amount'] ?? null, $total);

        $createdAt = $offline ? self::validateOfflineTimestamp($input['client_created_at'] ?? null) : null;

        $this->pdo->beginTransaction();
        try {
            $this->pdo->prepare(
                "INSERT INTO orders (created_at, total, received_amount, change_amount, status, mode, client_uuid,
                                     device_id, created_role, created_user_id, offline, revision, updated_at)
                 VALUES (COALESCE(?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')), ?, ?, ?, 'completed', ?, ?, ?, ?, ?, ?, 1,
                         strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))"
            )->execute([
                $createdAt, $total, $receivedAmount, $receivedAmount - $total, $mode, $clientUuid,
                $actor['device_id'] ?? null, $actor['role'], $actor['user_id'], $offline ? 1 : 0,
            ]);
            $orderId = (int) $this->pdo->lastInsertId();
            $this->insertItems($orderId, $resolved);
            $this->pdo->commit();
        } catch (Throwable $e) {
            $this->pdo->rollBack();
            // 同じ client_uuid が同時に届いたときは、先に入ったほうを返す
            if ($clientUuid !== null && $e instanceof PDOException && str_contains($e->getMessage(), 'UNIQUE')) {
                $existing = $this->getOrderByClientUuid($clientUuid);
                if ($existing !== null) {
                    return ['order' => $existing, 'created' => false, 'price_mismatches' => []];
                }
            }
            throw $e;
        }

        return ['order' => $this->getOrder($orderId), 'created' => true, 'price_mismatches' => $priceMismatches];
    }

    /**
     * 会計の内容（明細・預り金）を書き換え、修正記録を残す。
     * revision が今の値と違えば（他の端末で先に変わっていれば）OrderConflictException。
     *
     * @param array{role: string, device_id: ?string, user_id: int, name: string} $actor
     */
    public function updateOrder(int $id, array $input, array $actor, string $reason): ?array
    {
        if (!in_array($reason, [self::REASON_IN_CHECKOUT, self::REASON_EDIT], true)) {
            throw new InvalidArgumentException('invalid reason');
        }
        $before = $this->getOrder($id);
        if ($before === null) {
            return null;
        }
        if ($before['status'] !== 'completed') {
            throw new InvalidArgumentException('取消済みの会計は修正できません');
        }
        $this->assertRevision($before, $input['revision'] ?? null);

        // 元からある商品は、会計したときの単価のまま。品切れでも残してよい
        $existingPrices = [];
        foreach ($before['items'] as $item) {
            $existingPrices[$item['menu_item_id']] = $item['price'];
        }
        $unused = [];
        $resolved = $this->resolveItems($input['items'] ?? null, $existingPrices, false, $unused);
        $total = self::sumTotal($resolved);
        $receivedAmount = $before['mode'] === 'pro' && !array_key_exists('received_amount', $input)
            ? $total
            : $this->validateReceived($input['received_amount'] ?? null, $total);

        $this->pdo->beginTransaction();
        try {
            $update = $this->pdo->prepare(
                "UPDATE orders SET total = ?, received_amount = ?, change_amount = ?, revision = revision + 1,
                        updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
                 WHERE id = ? AND revision = ? AND status = 'completed'"
            );
            $update->execute([$total, $receivedAmount, $receivedAmount - $total, $id, $before['revision']]);
            if ($update->rowCount() === 0) {
                throw new OrderConflictException('この会計はほかの操作で更新されています。読み直してからやり直してください');
            }
            $this->pdo->prepare('DELETE FROM order_items WHERE order_id = ?')->execute([$id]);
            $this->insertItems($id, $resolved);
            $after = $this->getOrder($id);
            $this->recordRevision($before, $after, $reason, $actor);
            $this->pdo->commit();
        } catch (Throwable $e) {
            $this->pdo->rollBack();
            throw $e;
        }
        return $after;
    }

    /**
     * @param array{role: string, device_id: ?string, user_id: int, name: string} $actor
     */
    public function cancelOrder(int $id, array $actor, $expectedRevision = null): ?array
    {
        $before = $this->getOrder($id);
        if ($before === null) {
            return null;
        }
        if ($before['status'] === 'cancelled') {
            throw new InvalidArgumentException("order {$id} cannot be cancelled from status 'cancelled'");
        }
        if ($expectedRevision !== null) {
            $this->assertRevision($before, $expectedRevision);
        }

        $this->pdo->beginTransaction();
        try {
            $update = $this->pdo->prepare(
                "UPDATE orders SET status = 'cancelled', revision = revision + 1,
                        updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
                 WHERE id = ? AND status = 'completed'"
            );
            $update->execute([$id]);
            if ($update->rowCount() === 0) {
                throw new OrderConflictException('この会計はほかの操作で更新されています。読み直してからやり直してください');
            }
            $after = $this->getOrder($id);
            $this->recordRevision($before, $after, self::REASON_CANCEL, $actor);
            $this->pdo->commit();
        } catch (Throwable $e) {
            $this->pdo->rollBack();
            throw $e;
        }
        return $after;
    }

    public function setBookmark(int $id, $bookmarked): ?array
    {
        if (!is_bool($bookmarked)) {
            throw new InvalidArgumentException('bookmarked must be a boolean');
        }
        $stmt = $this->pdo->prepare('UPDATE orders SET bookmarked = ? WHERE id = ?');
        $stmt->execute([$bookmarked ? 1 : 0, $id]);
        return $stmt->rowCount() === 0 ? null : $this->getOrder($id);
    }

    public function listRevisions(int $id): array
    {
        $stmt = $this->pdo->prepare(
            'SELECT revision, reason, before_json, after_json, actor_role, actor_name, created_at
             FROM order_revisions WHERE order_id = ? ORDER BY id'
        );
        $stmt->execute([$id]);
        return array_map(fn ($r) => [
            'revision' => (int) $r['revision'],
            'reason' => $r['reason'],
            'before' => json_decode($r['before_json'], true),
            'after' => json_decode($r['after_json'], true),
            'actor_role' => $r['actor_role'],
            'actor_name' => $r['actor_name'],
            'created_at' => $r['created_at'],
        ], $stmt->fetchAll());
    }

    /**
     * スタッフが修正・取消できるのは「その人が最後に作った会計」だけ（直後に気づいた間違いの訂正用）
     */
    public function isLatestForUser(int $id, int $userId): bool
    {
        $stmt = $this->pdo->prepare('SELECT id FROM orders WHERE created_user_id = ? ORDER BY id DESC LIMIT 1');
        $stmt->execute([$userId]);
        return (int) $stmt->fetchColumn() === $id;
    }

    public static function validateToken($value, string $field, bool $optional): ?string
    {
        if ($value === null && $optional) {
            return null;
        }
        if (!is_string($value) || !preg_match('/^[A-Za-z0-9-]{8,64}$/', $value)) {
            throw new InvalidArgumentException("{$field} is invalid");
        }
        return $value;
    }

    private function assertRevision(array $order, $expected): void
    {
        if (!is_int($expected)) {
            throw new InvalidArgumentException('revision must be an integer');
        }
        if ($expected !== $order['revision']) {
            throw new OrderConflictException('この会計はほかの操作で更新されています。読み直してからやり直してください');
        }
    }

    /**
     * @param array<int, int> $existingPrices 元の会計にあった商品の単価（修正時）
     * @return list<array{menuItem: array, quantity: int, unitPrice: int}>
     */
    private function resolveItems($items, array $existingPrices, bool $offline, array &$priceMismatches): array
    {
        if (!is_array($items) || count($items) === 0) {
            throw new InvalidArgumentException('items must be a non-empty array');
        }
        if (count($items) > self::MAX_ITEMS) {
            throw new InvalidArgumentException('items must contain at most ' . self::MAX_ITEMS . ' entries');
        }

        $resolved = [];
        foreach ($items as $entry) {
            $menuItemId = is_array($entry) ? ($entry['menu_item_id'] ?? null) : null;
            $quantity = is_array($entry) ? ($entry['quantity'] ?? null) : null;

            if (!is_int($menuItemId) || $menuItemId <= 0) {
                throw new InvalidArgumentException('menu_item_id must be a positive integer');
            }
            if (isset($resolved[$menuItemId])) {
                throw new InvalidArgumentException('同じ商品が2行あります。1行にまとめてください');
            }
            $menuItem = $this->menuService->getMenuItem($menuItemId);
            if ($menuItem === null) {
                throw new InvalidArgumentException("menu_item_id {$menuItemId} not found");
            }
            if (!is_int($quantity) || $quantity <= 0 || $quantity > self::MAX_QUANTITY) {
                throw new InvalidArgumentException("invalid quantity for menu_item_id {$menuItemId}");
            }

            if (array_key_exists($menuItemId, $existingPrices)) {
                $unitPrice = $existingPrices[$menuItemId];
            } elseif ($offline) {
                $sent = $entry['unit_price'] ?? null;
                if (!is_int($sent) || $sent <= 0 || $sent > self::MAX_UNIT_PRICE) {
                    throw new InvalidArgumentException("invalid unit_price for menu_item_id {$menuItemId}");
                }
                $unitPrice = $sent;
                if ($sent !== $menuItem['price']) {
                    $priceMismatches[] = ['name' => $menuItem['name'], 'sent' => $sent, 'menu' => $menuItem['price']];
                }
            } else {
                if ($menuItem['is_soldout']) {
                    throw new InvalidArgumentException("{$menuItem['name']} は品切れです");
                }
                $unitPrice = $menuItem['price'];
            }
            $resolved[$menuItemId] = ['menuItem' => $menuItem, 'quantity' => $quantity, 'unitPrice' => $unitPrice];
        }
        return array_values($resolved);
    }

    private static function sumTotal(array $resolved): int
    {
        return array_reduce($resolved, fn ($sum, $r) => $sum + $r['unitPrice'] * $r['quantity'], 0);
    }

    private function validateReceived($receivedAmount, int $total): int
    {
        if (!is_int($receivedAmount) || $receivedAmount < $total || $receivedAmount > self::MAX_RECEIVED_AMOUNT) {
            throw new InvalidArgumentException('received_amount must be an integer >= total');
        }
        return $receivedAmount;
    }

    /**
     * 端末で会計した日時（ISO 8601）を DB の形式（UTC）にする。範囲外なら null（サーバーの受付時刻を使う）
     */
    private static function validateOfflineTimestamp($value): ?string
    {
        if (!is_string($value) || strlen($value) > 40) {
            return null;
        }
        try {
            $at = new DateTimeImmutable($value);
        } catch (Exception) {
            return null;
        }
        $diff = time() - $at->getTimestamp();
        if ($diff > self::OFFLINE_MAX_AGE_SECONDS || $diff < -self::OFFLINE_MAX_FUTURE_SECONDS) {
            return null;
        }
        return $at->setTimezone(new DateTimeZone('UTC'))->format('Y-m-d\TH:i:s.v\Z');
    }

    private function insertItems(int $orderId, array $resolved): void
    {
        $insertItem = $this->pdo->prepare(
            'INSERT INTO order_items (order_id, menu_item_id, quantity, unit_price) VALUES (?, ?, ?, ?)'
        );
        foreach ($resolved as $r) {
            $insertItem->execute([$orderId, $r['menuItem']['id'], $r['quantity'], $r['unitPrice']]);
        }
    }

    private function recordRevision(array $before, array $after, string $reason, array $actor): void
    {
        $snapshot = fn ($o) => json_encode([
            'status' => $o['status'],
            'total' => $o['total'],
            'received_amount' => $o['received_amount'],
            'change_amount' => $o['change_amount'],
            'items' => $o['items'],
        ], JSON_UNESCAPED_UNICODE);

        $this->pdo->prepare(
            'INSERT INTO order_revisions (order_id, revision, reason, before_json, after_json, actor_role, actor_user_id, actor_name)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
        )->execute([
            $after['id'], $after['revision'], $reason, $snapshot($before), $snapshot($after),
            $actor['role'], $actor['user_id'], $actor['name'],
        ]);
    }
}

final class OrderConflictException extends RuntimeException
{
}
