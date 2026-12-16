<?php

/**
 * 会計への問題報告・メモ（GitHub の issue のように、コメントを重ね、管理者が解決にする）
 */
final class IssueService
{
    public const KINDS = ['report', 'memo'];
    public const STATUSES = ['open', 'closed'];
    private const MAX_BODY_LENGTH = 1000;

    public function __construct(private PDO $pdo, private OrderService $orderService)
    {
    }

    /**
     * @param ?string $status open / closed / null（すべて）
     */
    public function listIssues(?string $status, ?int $orderId): array
    {
        $where = [];
        $params = [];
        if ($status !== null) {
            if (!in_array($status, self::STATUSES, true)) {
                throw new InvalidArgumentException('status must be open or closed');
            }
            $where[] = 'i.status = ?';
            $params[] = $status;
        }
        if ($orderId !== null) {
            $where[] = 'i.order_id = ?';
            $params[] = $orderId;
        }
        $sql = 'SELECT i.*, (SELECT COUNT(*) FROM order_issue_comments c WHERE c.issue_id = i.id) AS comment_count
                FROM order_issues i'
            . (count($where) > 0 ? ' WHERE ' . implode(' AND ', $where) : '')
            . ' ORDER BY i.id DESC LIMIT 500';
        $stmt = $this->pdo->prepare($sql);
        $stmt->execute($params);
        return array_map([$this, 'cast'], $stmt->fetchAll());
    }

    public function getIssue(int $id): ?array
    {
        $stmt = $this->pdo->prepare(
            'SELECT i.*, (SELECT COUNT(*) FROM order_issue_comments c WHERE c.issue_id = i.id) AS comment_count
             FROM order_issues i WHERE i.id = ?'
        );
        $stmt->execute([$id]);
        $row = $stmt->fetch();
        if ($row === false) {
            return null;
        }
        $issue = $this->cast($row);

        $stmt = $this->pdo->prepare(
            'SELECT id, body, author_role, author_name, created_at FROM order_issue_comments WHERE issue_id = ? ORDER BY id'
        );
        $stmt->execute([$id]);
        $issue['comments'] = array_map(fn ($c) => [
            'id' => (int) $c['id'],
            'body' => $c['body'],
            'author_role' => $c['author_role'],
            'author_name' => $c['author_name'],
            'created_at' => $c['created_at'],
        ], $stmt->fetchAll());
        return $issue;
    }

    /**
     * @param array{role: string, user_id: int, name: string} $actor
     */
    public function createIssue(array $input, array $actor): array
    {
        $orderId = $input['order_id'] ?? null;
        if (!is_int($orderId) || $this->orderService->getOrder($orderId) === null) {
            throw new InvalidArgumentException('order not found');
        }
        $kind = $input['kind'] ?? null;
        if (!in_array($kind, self::KINDS, true)) {
            throw new InvalidArgumentException('kind must be report or memo');
        }
        $body = self::validateBody($input['body'] ?? null);

        return $this->insertIssue($orderId, $kind, $body, $actor);
    }

    /**
     * システムが自動で作る報告（オフライン会計の単価差異など）
     */
    public function createSystemReport(int $orderId, string $body): array
    {
        return $this->insertIssue(
            $orderId, 'report', mb_substr($body, 0, self::MAX_BODY_LENGTH), ['role' => 'system', 'user_id' => null, 'name' => 'システム']
        );
    }

    private function insertIssue(int $orderId, string $kind, string $body, array $actor): array
    {
        $this->pdo->prepare(
            'INSERT INTO order_issues (order_id, kind, body, author_role, author_user_id, author_name) VALUES (?, ?, ?, ?, ?, ?)'
        )->execute([$orderId, $kind, $body, $actor['role'], $actor['user_id'], $actor['name']]);
        return $this->getIssue((int) $this->pdo->lastInsertId());
    }

    public function addComment(int $issueId, array $input, array $actor): ?array
    {
        if ($this->getIssue($issueId) === null) {
            return null;
        }
        $body = self::validateBody($input['body'] ?? null);
        $this->pdo->prepare(
            'INSERT INTO order_issue_comments (issue_id, body, author_role, author_user_id, author_name) VALUES (?, ?, ?, ?, ?)'
        )->execute([$issueId, $body, $actor['role'], $actor['user_id'], $actor['name']]);
        return $this->getIssue($issueId);
    }

    public function setStatus(int $issueId, $status): ?array
    {
        if (!in_array($status, self::STATUSES, true)) {
            throw new InvalidArgumentException('status must be open or closed');
        }
        $stmt = $this->pdo->prepare(
            "UPDATE order_issues
             SET status = ?, closed_at = CASE WHEN ? = 'closed' THEN strftime('%Y-%m-%dT%H:%M:%fZ', 'now') END
             WHERE id = ?"
        );
        $stmt->execute([$status, $status, $issueId]);
        return $stmt->rowCount() === 0 ? null : $this->getIssue($issueId);
    }

    private function cast(array $row): array
    {
        return [
            'id' => (int) $row['id'],
            'order_id' => (int) $row['order_id'],
            'kind' => $row['kind'],
            'status' => $row['status'],
            'body' => $row['body'],
            'author_role' => $row['author_role'],
            'author_name' => $row['author_name'],
            'created_at' => $row['created_at'],
            'closed_at' => $row['closed_at'],
            'comment_count' => (int) $row['comment_count'],
        ];
    }

    private static function validateBody($body): string
    {
        if (!is_string($body) || trim($body) === '') {
            throw new InvalidArgumentException('内容を入力してください');
        }
        $body = trim(str_replace("\r\n", "\n", $body));
        // 改行とタブ以外の制御文字は受け付けない
        if (!mb_check_encoding($body, 'UTF-8') || preg_match('/[\x00-\x08\x0B-\x1F\x7F]/', $body)) {
            throw new InvalidArgumentException('使えない文字が含まれています');
        }
        if (mb_strlen($body) > self::MAX_BODY_LENGTH) {
            throw new InvalidArgumentException('内容は' . self::MAX_BODY_LENGTH . '文字以内にしてください');
        }
        return $body;
    }
}
