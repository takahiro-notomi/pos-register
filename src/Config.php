<?php

/**
 * 設定値を返す。
 * config/config.php（共用サーバー用。公開フォルダの外に置く）にあればその値を、なければ環境変数（手元の確認用）を使う。
 */
final class Config
{
    private static ?array $values = null;

    public static function get(string $name): ?string
    {
        if (self::$values === null) {
            // POS_CONFIG_FILE は手元での確認用（scripts/dev-server.sh が config.php を読まないようにする）
            $file = getenv('POS_CONFIG_FILE') ?: __DIR__ . '/../config/config.php';
            $loaded = is_file($file) ? require $file : [];
            self::$values = is_array($loaded) ? $loaded : [];
        }

        if (array_key_exists($name, self::$values)) {
            $value = self::$values[$name];
            if (is_bool($value)) {
                return $value ? '1' : '0';
            }
            return is_scalar($value) ? (string) $value : null;
        }

        $env = getenv($name);
        return $env === false ? null : $env;
    }
}
