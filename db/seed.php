<?php

const SEED_MENU_ITEMS = [
    ['name' => '唐揚げ', 'price' => 500, 'category' => 'フード'],
    ['name' => 'フランクフルト', 'price' => 400, 'category' => 'フード'],
    ['name' => '焼きそば', 'price' => 600, 'category' => 'フード'],
    ['name' => 'たこ焼き', 'price' => 500, 'category' => 'フード'],
    ['name' => 'ポテト', 'price' => 400, 'category' => 'フード'],
    ['name' => '生ビール', 'price' => 600, 'category' => 'ドリンク'],
    ['name' => 'ソフトドリンク', 'price' => 300, 'category' => 'ドリンク'],
    ['name' => 'ウーロン茶', 'price' => 300, 'category' => 'ドリンク'],
    ['name' => 'かき氷', 'price' => 400, 'category' => 'デザート'],
];

function seed_if_empty(PDO $pdo): void
{
    $count = (int) $pdo->query('SELECT COUNT(*) FROM menu_items')->fetchColumn();
    if ($count > 0) {
        return;
    }

    $stmt = $pdo->prepare(
        'INSERT INTO menu_items (name, price, category, is_soldout) VALUES (:name, :price, :category, 0)'
    );

    $pdo->beginTransaction();
    try {
        foreach (SEED_MENU_ITEMS as $item) {
            $stmt->execute($item);
        }
        $pdo->commit();
    } catch (Throwable $e) {
        $pdo->rollBack();
        throw $e;
    }
}
