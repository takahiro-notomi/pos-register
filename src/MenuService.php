<?php

final class MenuService
{
    private const MAX_NAME_LENGTH = 50;
    private const MAX_CATEGORY_LENGTH = 30;
    private const MAX_PRICE = 100000;

    public function __construct(private PDO $pdo)
    {
    }

    public function listMenuItems(): array
    {
        $sql = "SELECT * FROM menu_items
                ORDER BY CASE category
                  WHEN 'フード' THEN 0
                  WHEN 'ドリンク' THEN 1
                  WHEN 'デザート' THEN 2
                  ELSE 3
                END, id";
        return array_map([$this, 'cast'], $this->pdo->query($sql)->fetchAll());
    }

    public function getMenuItem($id): ?array
    {
        $stmt = $this->pdo->prepare('SELECT * FROM menu_items WHERE id = ?');
        $stmt->execute([$id]);
        $row = $stmt->fetch();
        return $row === false ? null : $this->cast($row);
    }

    private function cast(array $row): array
    {
        $row['id'] = (int) $row['id'];
        $row['price'] = (int) $row['price'];
        $row['is_soldout'] = (int) $row['is_soldout'];
        return $row;
    }

    public function createMenuItem(array $input): array
    {
        $name = $this->validateName($input['name'] ?? null);
        $price = $this->validatePrice($input['price'] ?? null);
        $category = $this->validateCategory($input['category'] ?? null);

        $isSoldout = false;
        if (array_key_exists('is_soldout', $input)) {
            if (!is_bool($input['is_soldout'])) {
                throw new InvalidArgumentException('is_soldout must be a boolean');
            }
            $isSoldout = $input['is_soldout'];
        }

        $stmt = $this->pdo->prepare(
            'INSERT INTO menu_items (name, price, category, is_soldout) VALUES (?, ?, ?, ?)'
        );
        $stmt->execute([$name, $price, $category, $isSoldout ? 1 : 0]);

        return $this->getMenuItem((int) $this->pdo->lastInsertId());
    }

    public function updateMenuItem(int $id, array $input): ?array
    {
        $fields = [];
        $params = [];

        if (array_key_exists('name', $input)) {
            $fields[] = 'name = ?';
            $params[] = $this->validateName($input['name']);
        }
        if (array_key_exists('price', $input)) {
            $fields[] = 'price = ?';
            $params[] = $this->validatePrice($input['price']);
        }
        if (array_key_exists('category', $input)) {
            $fields[] = 'category = ?';
            $params[] = $this->validateCategory($input['category']);
        }
        if (array_key_exists('is_soldout', $input)) {
            if (!is_bool($input['is_soldout'])) {
                throw new InvalidArgumentException('is_soldout must be a boolean');
            }
            $fields[] = 'is_soldout = ?';
            $params[] = $input['is_soldout'] ? 1 : 0;
        }

        if (count($fields) === 0) {
            throw new InvalidArgumentException('no updatable fields provided');
        }

        $params[] = $id;
        $this->pdo->prepare('UPDATE menu_items SET ' . implode(', ', $fields) . ' WHERE id = ?')
            ->execute($params);

        return $this->getMenuItem($id);
    }

    public function deleteMenuItem(int $id): bool
    {
        if ($this->getMenuItem($id) === null) {
            return false;
        }

        try {
            $this->pdo->prepare('DELETE FROM menu_items WHERE id = ?')->execute([$id]);
        } catch (PDOException $e) {
            if (str_contains($e->getMessage(), 'FOREIGN KEY constraint failed')) {
                throw new InvalidArgumentException(
                    'この商品は過去の注文で使用されているため削除できません。品切れ設定をご利用ください。'
                );
            }
            throw $e;
        }

        return true;
    }

    private function validateName($name): string
    {
        return $this->validateLabel($name, 'name', self::MAX_NAME_LENGTH);
    }

    private function validatePrice($price): int
    {
        if (!is_int($price) || $price <= 0 || $price > self::MAX_PRICE) {
            throw new InvalidArgumentException('price must be an integer between 1 and ' . self::MAX_PRICE);
        }
        return $price;
    }

    private function validateCategory($category): string
    {
        return $this->validateLabel($category, 'category', self::MAX_CATEGORY_LENGTH);
    }

    private function validateLabel($value, string $field, int $maxLength): string
    {
        if (!is_string($value) || trim($value) === '') {
            throw new InvalidArgumentException("{$field} must be a non-empty string");
        }
        $value = trim($value);
        if (!mb_check_encoding($value, 'UTF-8') || preg_match('/\p{Cc}/u', $value)) {
            throw new InvalidArgumentException("{$field} contains invalid characters");
        }
        if (mb_strlen($value) > $maxLength) {
            throw new InvalidArgumentException("{$field} must be at most {$maxLength} characters");
        }
        return $value;
    }
}
