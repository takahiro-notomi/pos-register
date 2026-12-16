<?php

// DB の版を PRAGMA user_version で管理し、古い DB を新しい形に移行する。
// schema.sql は v1 のテーブル（CREATE TABLE IF NOT EXISTS）だけを持ち、追加分はここで足す。
// 本番の app.db をそのまま引き継げるよう、各手順は何度流しても壊れないように書く。

const DB_SCHEMA_VERSION = 3;

function migrate_database(PDO $pdo): void
{
    $version = (int) $pdo->query('PRAGMA user_version')->fetchColumn();
    if ($version >= DB_SCHEMA_VERSION) {
        return;
    }

    $pdo->beginTransaction();
    try {
        if ($version < 2) {
            migrate_to_v2($pdo);
        }
        if ($version < 3) {
            migrate_to_v3($pdo);
        }
        $pdo->exec('PRAGMA user_version = ' . DB_SCHEMA_VERSION);
        $pdo->commit();
    } catch (Throwable $e) {
        $pdo->rollBack();
        throw $e;
    }
}

function add_column_if_missing(PDO $pdo, string $table, string $column, string $definition): void
{
    $columns = array_column($pdo->query("PRAGMA table_info({$table})")->fetchAll(), 'name');
    if (!in_array($column, $columns, true)) {
        $pdo->exec("ALTER TABLE {$table} ADD COLUMN {$column} {$definition}");
    }
}

/**
 * v1.1.0: 単価の保存、会計の修正記録、問題報告、オフライン再送のための列とテーブル
 */
function migrate_to_v2(PDO $pdo): void
{
    // 会計時の単価。既存の明細には今のメニュー価格を入れる（v1 の表示と同じ値になる）
    add_column_if_missing($pdo, 'order_items', 'unit_price', 'INTEGER');
    $pdo->exec(
        'UPDATE order_items SET unit_price = (SELECT price FROM menu_items WHERE menu_items.id = order_items.menu_item_id)
         WHERE unit_price IS NULL'
    );

    add_column_if_missing($pdo, 'orders', 'mode', "TEXT NOT NULL DEFAULT 'normal'");
    add_column_if_missing($pdo, 'orders', 'client_uuid', 'TEXT');
    add_column_if_missing($pdo, 'orders', 'device_id', 'TEXT');
    add_column_if_missing($pdo, 'orders', 'created_role', 'TEXT');
    add_column_if_missing($pdo, 'orders', 'updated_at', 'TEXT');
    add_column_if_missing($pdo, 'orders', 'revision', 'INTEGER NOT NULL DEFAULT 1');
    add_column_if_missing($pdo, 'orders', 'bookmarked', 'INTEGER NOT NULL DEFAULT 0');
    add_column_if_missing($pdo, 'orders', 'offline', 'INTEGER NOT NULL DEFAULT 0');

    $pdo->exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_client_uuid ON orders (client_uuid)');
    $pdo->exec('CREATE INDEX IF NOT EXISTS idx_orders_device ON orders (device_id, id)');
    $pdo->exec('CREATE INDEX IF NOT EXISTS idx_order_items_order ON order_items (order_id)');

    // 会計の修正・取消の記録（誰がいつ何を何に変えたか）
    $pdo->exec(
        "CREATE TABLE IF NOT EXISTS order_revisions (
           id INTEGER PRIMARY KEY AUTOINCREMENT,
           order_id INTEGER NOT NULL REFERENCES orders(id),
           revision INTEGER NOT NULL,
           reason TEXT NOT NULL,
           before_json TEXT NOT NULL,
           after_json TEXT NOT NULL,
           actor_role TEXT NOT NULL,
           created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
         )"
    );
    $pdo->exec('CREATE INDEX IF NOT EXISTS idx_order_revisions_order ON order_revisions (order_id, id)');

    // 問題報告・メモ（GitHub の issue のように、コメントを重ねて管理者が解決にする）
    $pdo->exec(
        "CREATE TABLE IF NOT EXISTS order_issues (
           id INTEGER PRIMARY KEY AUTOINCREMENT,
           order_id INTEGER NOT NULL REFERENCES orders(id),
           kind TEXT NOT NULL,
           status TEXT NOT NULL DEFAULT 'open',
           body TEXT NOT NULL,
           author_role TEXT NOT NULL,
           created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
           closed_at TEXT
         )"
    );
    $pdo->exec('CREATE INDEX IF NOT EXISTS idx_order_issues_order ON order_issues (order_id)');
    $pdo->exec('CREATE INDEX IF NOT EXISTS idx_order_issues_status ON order_issues (status, id)');

    $pdo->exec(
        "CREATE TABLE IF NOT EXISTS order_issue_comments (
           id INTEGER PRIMARY KEY AUTOINCREMENT,
           issue_id INTEGER NOT NULL REFERENCES order_issues(id),
           body TEXT NOT NULL,
           author_role TEXT NOT NULL,
           created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
         )"
    );
    $pdo->exec('CREATE INDEX IF NOT EXISTS idx_order_issue_comments_issue ON order_issue_comments (issue_id, id)');
}

/**
 * 貸与版: ロール + ID + パスワードのアカウント。会計・修正・報告に「誰が」を残す
 */
function migrate_to_v3(PDO $pdo): void
{
    $pdo->exec(
        "CREATE TABLE IF NOT EXISTS users (
           id INTEGER PRIMARY KEY AUTOINCREMENT,
           login_id TEXT NOT NULL UNIQUE COLLATE NOCASE,
           display_name TEXT NOT NULL,
           role TEXT NOT NULL,
           password_hash TEXT NOT NULL,
           version TEXT NOT NULL,
           active INTEGER NOT NULL DEFAULT 1,
           created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
           updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
           last_login_at TEXT
         )"
    );

    add_column_if_missing($pdo, 'login_attempts', 'login_id', 'TEXT');
    $pdo->exec('CREATE INDEX IF NOT EXISTS idx_login_attempts_login ON login_attempts (ip, login_id, attempted_at)');

    add_column_if_missing($pdo, 'orders', 'created_user_id', 'INTEGER REFERENCES users(id)');
    $pdo->exec('CREATE INDEX IF NOT EXISTS idx_orders_user ON orders (created_user_id, id)');
    add_column_if_missing($pdo, 'order_revisions', 'actor_user_id', 'INTEGER');
    add_column_if_missing($pdo, 'order_revisions', 'actor_name', 'TEXT');
    add_column_if_missing($pdo, 'order_issues', 'author_user_id', 'INTEGER');
    add_column_if_missing($pdo, 'order_issues', 'author_name', 'TEXT');
    add_column_if_missing($pdo, 'order_issue_comments', 'author_user_id', 'INTEGER');
    add_column_if_missing($pdo, 'order_issue_comments', 'author_name', 'TEXT');
}
