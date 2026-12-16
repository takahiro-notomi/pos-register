<?php

final class Database
{
    private static ?PDO $pdo = null;

    public static function get(): PDO
    {
        if (self::$pdo === null) {
            self::$pdo = self::connect();
        }
        return self::$pdo;
    }

    private static function connect(): PDO
    {
        $dbPath = Config::get('DB_PATH') ?: __DIR__ . '/../data/app.db';
        $dir = dirname($dbPath);
        if (!is_dir($dir)) {
            mkdir($dir, 0750, true);
        }

        $pdo = new PDO('sqlite:' . $dbPath);
        $pdo->setAttribute(PDO::ATTR_ERRMODE, PDO::ERRMODE_EXCEPTION);
        $pdo->setAttribute(PDO::ATTR_DEFAULT_FETCH_MODE, PDO::FETCH_ASSOC);
        // 共用サーバーのディスクでは WAL の共有メモリが使えないことがあるため、従来のロールバックジャーナルを使う
        $pdo->exec('PRAGMA journal_mode = DELETE');
        $pdo->exec('PRAGMA foreign_keys = ON');
        $pdo->exec('PRAGMA busy_timeout = 5000');

        $pdo->exec(file_get_contents(__DIR__ . '/../db/schema.sql'));

        require_once __DIR__ . '/../db/migrate.php';
        migrate_database($pdo);

        require_once __DIR__ . '/../db/seed.php';
        seed_if_empty($pdo);

        return $pdo;
    }
}
