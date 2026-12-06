<?php
declare(strict_types=1);

/** Repeat-safe schema upgrade for purpose-isolated OTP challenges. */
final class OtpPurposeMigration
{
    private const INDEX = 'idx_user_purpose_active';
    private const INDEX_COLUMNS = ['user_id', 'purpose', 'is_used', 'is_invalidated', 'expires_at'];

    public static function apply(PDO $db): void
    {
        if ($db->inTransaction()) throw new LogicException('OTP DDL requires a connection outside a transaction.');
        $schema = $db->query('SELECT DATABASE()')->fetchColumn();
        if (!is_string($schema) || $schema === '') throw new LogicException('Select a database before applying the OTP migration.');
        $lockName = 'echotrace:otp-purpose:' . substr(hash('sha256', $schema), 0, 32);
        $lock = $db->prepare('SELECT GET_LOCK(?,10)');
        $lock->execute([$lockName]);
        if ((int)$lock->fetchColumn() !== 1) throw new RuntimeException('Unable to acquire the OTP migration lock.');
        try {
            $table = $db->prepare("SELECT COUNT(*) FROM information_schema.TABLES
                WHERE TABLE_SCHEMA=? AND TABLE_NAME='email_verification_challenges'");
            $table->execute([$schema]);
            if ((int)$table->fetchColumn() !== 1) throw new RuntimeException('OTP migration requires email_verification_challenges.');

            $column = $db->prepare("SELECT COLUMN_TYPE,IS_NULLABLE,COLUMN_DEFAULT FROM information_schema.COLUMNS
                WHERE TABLE_SCHEMA=? AND TABLE_NAME='email_verification_challenges' AND COLUMN_NAME='purpose'");
            $column->execute([$schema]);
            $definition = $column->fetch(PDO::FETCH_ASSOC);
            if (!$definition) {
                $db->exec("ALTER TABLE email_verification_challenges
                    ADD COLUMN purpose ENUM('registration','login') NOT NULL DEFAULT 'registration' AFTER user_id");
            } elseif (strtolower((string)$definition['COLUMN_TYPE']) !== "enum('registration','login')"
                || $definition['IS_NULLABLE'] !== 'NO' || $definition['COLUMN_DEFAULT'] !== 'registration') {
                throw new RuntimeException('OTP schema drift: purpose must be ENUM(registration,login), NOT NULL, default registration.');
            }

            $index = $db->prepare("SELECT NON_UNIQUE,COLUMN_NAME,SEQ_IN_INDEX
                FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=? AND TABLE_NAME='email_verification_challenges'
                  AND INDEX_NAME=? ORDER BY SEQ_IN_INDEX");
            $index->execute([$schema, self::INDEX]);
            $parts = $index->fetchAll(PDO::FETCH_ASSOC);
            if (!$parts) {
                $db->exec('CREATE INDEX `' . self::INDEX . '` ON email_verification_challenges
                    (`user_id`,`purpose`,`is_used`,`is_invalidated`,`expires_at`)');
            } else {
                $columns = array_column($parts, 'COLUMN_NAME');
                $positions = array_map('intval', array_column($parts, 'SEQ_IN_INDEX'));
                $nonUnique = array_unique(array_map('intval', array_column($parts, 'NON_UNIQUE')));
                if (count($parts) !== count(self::INDEX_COLUMNS) || $columns !== self::INDEX_COLUMNS
                    || $positions !== [1,2,3,4,5] || $nonUnique !== [1]) {
                    throw new RuntimeException('OTP schema drift: idx_user_purpose_active has an incompatible definition.');
                }
            }
        } finally {
            $release = $db->prepare('SELECT RELEASE_LOCK(?)');
            $release->execute([$lockName]);
        }
    }
}
