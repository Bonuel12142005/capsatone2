<?php
declare(strict_types=1);

/** The web bootstrap never invokes these ordered, explicit migrations. */
final class BillingMigrations
{
    private const ACTOR_RETENTION_MIGRATION = '20261204_restrict_billing_actor_deletion.sql';
    private const PROOF_HASH_MIGRATION = '20261205_unique_billing_proof_sha256.sql';
    private const MIGRATIONS = [
        '20261203_create_billing_foundation.sql',
        '20261203_seed_billing_plan_identities.sql',
        self::ACTOR_RETENTION_MIGRATION,
        self::PROOF_HASH_MIGRATION,
    ];

    public static function apply(PDO $db): void
    {
        if ($db->inTransaction()) throw new LogicException('Billing DDL requires a connection outside a transaction.');
        $schema = $db->query('SELECT DATABASE()')->fetchColumn();
        if (!is_string($schema) || $schema === '') throw new LogicException('Select a database before applying billing migrations.');
        $lock = 'echotrace:billing:' . substr(hash('sha256', $schema), 0, 40);
        $acquire = $db->prepare('SELECT GET_LOCK(?, 10)');
        $acquire->execute([$lock]);
        if ((int)$acquire->fetchColumn() !== 1) throw new RuntimeException('Unable to acquire the billing migration lock.');
        try {
            // Check before any DDL so an old duplicate proof never causes partial migration changes.
            self::preflightProofHashes($db, $schema);
            foreach (self::MIGRATIONS as $index => $file) {
                $sql = file_get_contents(__DIR__ . '/../../database/migrations/' . $file);
                if ($sql === false) throw new RuntimeException('Billing migration file is missing.');
                $sql = preg_replace('/^\h*--[^\r\n]*/m', '', $sql);
                if ($file === self::ACTOR_RETENTION_MIGRATION) {
                    self::ensureRestrictiveActorForeignKey($db, $schema, 'billing_payments',
                        'fk_bill_payment_reviewer', 'reviewer_user_id');
                    self::ensureRestrictiveActorForeignKey($db, $schema, 'billing_audit_events',
                        'fk_bill_audit_actor', 'actor_user_id');
                } elseif ($file === self::PROOF_HASH_MIGRATION) {
                    self::ensureUniqueProofHashIndex($db, $schema, (string)$sql);
                } else {
                    foreach (explode(';', (string)$sql) as $statement) {
                        if (trim($statement) !== '') $db->exec($statement);
                    }
                }
                if ($index === 0 || $index === count(self::MIGRATIONS) - 1) {
                    $latest = $index === count(self::MIGRATIONS) - 1;
                    self::validateSnapshot(self::readSnapshot($db, $schema), $latest, $latest, $latest);
                }
            }
        } finally {
            $release = $db->prepare('SELECT RELEASE_LOCK(?)');
            $release->execute([$lock]);
        }
    }

    /** Reject existing duplicate content before any migration DDL or file operation. */
    private static function preflightProofHashes(PDO $db, string $schema): void
    {
        $table = $db->prepare("SELECT COUNT(*) FROM information_schema.TABLES
            WHERE TABLE_SCHEMA=? AND TABLE_NAME='billing_payment_proofs'");
        $table->execute([$schema]);
        if ((int)$table->fetchColumn() === 0) return;
        $column = $db->prepare("SELECT COUNT(*) FROM information_schema.COLUMNS
            WHERE TABLE_SCHEMA=? AND TABLE_NAME='billing_payment_proofs' AND COLUMN_NAME='sha256'");
        $column->execute([$schema]);
        if ((int)$column->fetchColumn() === 0) return; // Later schema validation reports incompatible tables.
        $duplicate = $db->query('SELECT 1 FROM billing_payment_proofs GROUP BY sha256 HAVING COUNT(*)>1 LIMIT 1')
            ->fetchColumn();
        if ($duplicate !== false) {
            throw new RuntimeException('Billing migration stopped: duplicate payment-proof SHA-256 values exist; no proof records or files were changed.');
        }
    }

    /** Install or validate the global content-uniqueness index after duplicate preflight. */
    private static function ensureUniqueProofHashIndex(PDO $db, string $schema, string $sql): void
    {
        $query = $db->prepare("SELECT NON_UNIQUE,COLUMN_NAME,SEQ_IN_INDEX
            FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=? AND TABLE_NAME='billing_payment_proofs'
              AND INDEX_NAME='uq_bill_proof_sha256' ORDER BY SEQ_IN_INDEX");
        $query->execute([$schema]);
        $rows = $query->fetchAll(PDO::FETCH_ASSOC);
        if ($rows) {
            if (count($rows) !== 1 || (int)$rows[0]['NON_UNIQUE'] !== 0
                || $rows[0]['COLUMN_NAME'] !== 'sha256' || (int)$rows[0]['SEQ_IN_INDEX'] !== 1) {
                throw new RuntimeException('Billing schema drift: uq_bill_proof_sha256 must uniquely index only sha256.');
            }
            return;
        }
        try {
            foreach (explode(';', $sql) as $statement) {
                if (trim($statement) !== '') $db->exec($statement);
            }
        } catch (PDOException $error) {
            if ((int)($error->errorInfo[1] ?? 0) === 1062) {
                throw new RuntimeException('Billing migration stopped: duplicate payment-proof SHA-256 values exist; no proof records or files were changed.', 0, $error);
            }
            throw $error;
        }
    }

    /** Upgrade old actor rules one constraint at a time and recover safely after partial DDL. */
    private static function ensureRestrictiveActorForeignKey(
        PDO $db,
        string $schema,
        string $table,
        string $constraint,
        string $column
    ): void {
        $ruleQuery = $db->prepare("SELECT DELETE_RULE FROM information_schema.REFERENTIAL_CONSTRAINTS
            WHERE CONSTRAINT_SCHEMA=? AND TABLE_NAME=? AND CONSTRAINT_NAME=?");
        $ruleQuery->execute([$schema, $table, $constraint]);
        $rule = $ruleQuery->fetchColumn();

        $columnsQuery = $db->prepare("SELECT COLUMN_NAME,REFERENCED_TABLE_NAME,REFERENCED_COLUMN_NAME
            FROM information_schema.KEY_COLUMN_USAGE
            WHERE CONSTRAINT_SCHEMA=? AND TABLE_NAME=? AND CONSTRAINT_NAME=?
              AND REFERENCED_TABLE_NAME IS NOT NULL ORDER BY ORDINAL_POSITION");
        $columnsQuery->execute([$schema, $table, $constraint]);
        $columns = $columnsQuery->fetchAll(PDO::FETCH_ASSOC);

        if ($rule === false) {
            $alternate = $db->prepare("SELECT COUNT(*) FROM information_schema.KEY_COLUMN_USAGE
                WHERE CONSTRAINT_SCHEMA=? AND TABLE_NAME=? AND COLUMN_NAME=?
                  AND REFERENCED_TABLE_NAME='users'");
            $alternate->execute([$schema, $table, $column]);
            if ((int)$alternate->fetchColumn() !== 0) {
                throw new RuntimeException("Billing schema drift: actor foreign key $table.$column has an unexpected name.");
            }
            $db->exec("ALTER TABLE `$table` ADD CONSTRAINT `$constraint` FOREIGN KEY (`$column`)
                REFERENCES `users` (`id`) ON DELETE RESTRICT");
            return;
        }

        if (count($columns) !== 1 || $columns[0]['COLUMN_NAME'] !== $column
            || $columns[0]['REFERENCED_TABLE_NAME'] !== 'users'
            || $columns[0]['REFERENCED_COLUMN_NAME'] !== 'id') {
            throw new RuntimeException("Billing schema drift: actor foreign key $table.$constraint has incompatible columns.");
        }
        if (strtoupper((string)$rule) === 'RESTRICT') return;

        // MySQL 8.4 does not permit dropping and re-adding one symbol in the same ALTER.
        // Separate statements also let a later invocation recover if the ADD did not finish.
        $db->exec("ALTER TABLE `$table` DROP FOREIGN KEY `$constraint`");
        $db->exec("ALTER TABLE `$table` ADD CONSTRAINT `$constraint` FOREIGN KEY (`$column`)
            REFERENCES `users` (`id`) ON DELETE RESTRICT");
    }

    /** Public for database-free tests of the validator's required schema contract. */
    public static function requirements(): array
    {
        return [
            'billing_plans' => ['columns' => ['id','code','display_name','is_available','created_at','updated_at'],
                'indexes' => ['PRIMARY','uq_billing_plan_code'], 'foreign_keys' => []],
            'billing_plan_versions' => ['columns' => ['id','plan_id','version_no','billing_interval','price_minor','currency','scan_limit','quota_window','entitlements_json','is_available','created_at'],
                'indexes' => ['PRIMARY','uq_billing_plan_version'], 'foreign_keys' => ['fk_bill_version_plan' => null]],
            'billing_accounts' => ['columns' => ['id','user_id','state_version','created_at','updated_at'],
                'indexes' => ['PRIMARY','uq_billing_account_user'], 'foreign_keys' => ['fk_bill_account_user' => null]],
            'billing_change_requests' => ['columns' => ['id','account_id','requested_plan_version_id','request_type','status','expected_account_version','effective_at','created_at','updated_at'],
                'indexes' => ['PRIMARY','uq_bill_change_account_plan','idx_bill_change_status'], 'foreign_keys' => ['fk_bill_change_account' => null,'fk_bill_change_version' => null]],
            'billing_payment_methods' => ['columns' => ['id','rail','reference_namespace','version_no','display_name','instructions','is_available','created_at'],
                'indexes' => ['PRIMARY','uq_bill_method_version','uq_bill_method_ref_scope'], 'foreign_keys' => []],
            'billing_payment_intents' => ['columns' => ['id','account_id','change_request_id','plan_version_id','payment_method_id','amount_minor','currency','expires_at','created_at'],
                'indexes' => ['PRIMARY','uq_bill_intent_owner_method','idx_bill_intent_account_expiry'], 'foreign_keys' => ['fk_bill_intent_change' => null,'fk_bill_intent_version' => null,'fk_bill_intent_method' => null]],
            'billing_payments' => ['columns' => ['id','account_id','intent_id','payment_method_id','rail','reference_namespace','reference_normalized','status','reviewer_user_id','decided_at','decision_reason','created_at'],
                'indexes' => ['PRIMARY','uq_bill_payment_intent','uq_bill_payment_reference','uq_bill_payment_account_id','idx_bill_payment_queue','idx_bill_payment_decided'],
                'foreign_keys' => ['fk_bill_payment_intent' => null,'fk_bill_payment_scope' => null,'fk_bill_payment_reviewer' => 'RESTRICT']],
            'billing_payment_proofs' => ['columns' => ['id','payment_id','proof_version','object_key','sha256','mime_type','size_bytes','validation_status','created_at'],
                'indexes' => ['PRIMARY','uq_bill_proof_version','uq_bill_proof_object','uq_bill_proof_sha256'], 'foreign_keys' => ['fk_bill_proof_payment' => null]],
            'billing_subscription_terms' => ['columns' => ['id','account_id','payment_id','starts_at','expires_at','created_at'],
                'indexes' => ['PRIMARY','uq_bill_term_payment','idx_bill_term_period'], 'foreign_keys' => ['fk_bill_term_payment' => null]],
            'billing_usage_windows' => ['columns' => ['id','account_id','starts_at','ends_at','scan_limit','reserved_scans','used_scans','created_at'],
                'indexes' => ['PRIMARY','uq_bill_window_period','uq_bill_window_account_id'], 'foreign_keys' => ['fk_bill_window_account' => null]],
            'billing_usage_requests' => ['columns' => ['id','account_id','usage_window_id','request_id','scan_id','status','reservation_expires_at','created_at','updated_at'],
                'indexes' => ['PRIMARY','uq_bill_usage_request','idx_bill_usage_recovery'], 'foreign_keys' => ['fk_bill_usage_window' => null,'fk_bill_usage_scan' => null]],
            'billing_audit_events' => ['columns' => ['id','account_id','actor_user_id','event_type','entity_type','entity_id','request_id','details_json','created_at'],
                'indexes' => ['PRIMARY','idx_bill_audit_account','idx_bill_audit_entity'], 'foreign_keys' => ['fk_bill_audit_account' => null,'fk_bill_audit_actor' => 'RESTRICT']],
        ];
    }

    /** @param array<string,array{columns:list<string>,indexes:list<string>,foreign_keys:array<string,?string>}> $snapshot */
    public static function validateSnapshot(
        array $snapshot,
        bool $requireActorRestriction = true,
        bool $requireActorForeignKeys = true,
        bool $requireProofHashIndex = true
    ): void
    {
        foreach (self::requirements() as $table => $required) {
            $actual = $snapshot[$table] ?? null;
            if (!is_array($actual)) throw new RuntimeException("Billing schema drift: required table $table is missing.");
            $columns = array_fill_keys(array_map('strtolower', $actual['columns'] ?? []), true);
            $indexes = array_fill_keys(array_map('strtolower', $actual['indexes'] ?? []), true);
            $foreignKeys = [];
            foreach (($actual['foreign_keys'] ?? []) as $name => $deleteRule) $foreignKeys[strtolower((string)$name)] = strtoupper((string)$deleteRule);
            foreach ($required['columns'] as $column) {
                if (!isset($columns[strtolower($column)])) throw new RuntimeException("Billing schema drift: required column $table.$column is missing.");
            }
            foreach ($required['indexes'] as $index) {
                if ($table === 'billing_payment_proofs' && $index === 'uq_bill_proof_sha256' && !$requireProofHashIndex) continue;
                if (!isset($indexes[strtolower($index)])) throw new RuntimeException("Billing schema drift: required index $table.$index is missing.");
            }
            foreach ($required['foreign_keys'] as $foreignKey => $deleteRule) {
                if (!array_key_exists(strtolower($foreignKey), $foreignKeys)) {
                    $actorForeignKey = ($table === 'billing_payments' && $foreignKey === 'fk_bill_payment_reviewer')
                        || ($table === 'billing_audit_events' && $foreignKey === 'fk_bill_audit_actor');
                    if ($actorForeignKey && !$requireActorForeignKeys) continue;
                    throw new RuntimeException("Billing schema drift: required foreign key $table.$foreignKey is missing.");
                }
                if ($requireActorRestriction && $deleteRule !== null && $foreignKeys[strtolower($foreignKey)] !== $deleteRule) {
                    throw new RuntimeException("Billing schema drift: foreign key $table.$foreignKey must use ON DELETE $deleteRule.");
                }
            }
        }
    }

    /** Read-only runtime check used before enforcing scan quotas. */
    public static function validateCurrentSchema(PDO $db): void
    {
        $schema = $db->query('SELECT DATABASE()')->fetchColumn();
        if (!is_string($schema) || $schema === '') {
            throw new RuntimeException('Billing schema validation requires a selected database.');
        }
        self::validateSnapshot(self::readSnapshot($db, $schema));
    }

    private static function readSnapshot(PDO $db, string $schema): array
    {
        $tables = array_keys(self::requirements());
        $marks = implode(',', array_fill(0, count($tables), '?'));
        $params = [$schema, ...$tables];
        $snapshot = [];
        foreach ($tables as $table) $snapshot[$table] = ['columns' => [], 'indexes' => [], 'foreign_keys' => []];
        $columns = $db->prepare("SELECT TABLE_NAME,COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=? AND TABLE_NAME IN ($marks)");
        $columns->execute($params);
        foreach ($columns->fetchAll(PDO::FETCH_ASSOC) as $row) $snapshot[$row['TABLE_NAME']]['columns'][] = $row['COLUMN_NAME'];
        $indexes = $db->prepare("SELECT TABLE_NAME,INDEX_NAME FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=? AND TABLE_NAME IN ($marks)");
        $indexes->execute($params);
        foreach ($indexes->fetchAll(PDO::FETCH_ASSOC) as $row) $snapshot[$row['TABLE_NAME']]['indexes'][] = $row['INDEX_NAME'];
        $foreignKeys = $db->prepare("SELECT k.TABLE_NAME,k.CONSTRAINT_NAME,r.DELETE_RULE
            FROM information_schema.KEY_COLUMN_USAGE k
            JOIN information_schema.REFERENTIAL_CONSTRAINTS r
              ON r.CONSTRAINT_SCHEMA=k.CONSTRAINT_SCHEMA AND r.TABLE_NAME=k.TABLE_NAME AND r.CONSTRAINT_NAME=k.CONSTRAINT_NAME
            WHERE k.CONSTRAINT_SCHEMA=? AND k.TABLE_NAME IN ($marks) AND k.REFERENCED_TABLE_NAME IS NOT NULL");
        $foreignKeys->execute($params);
        foreach ($foreignKeys->fetchAll(PDO::FETCH_ASSOC) as $row) $snapshot[$row['TABLE_NAME']]['foreign_keys'][$row['CONSTRAINT_NAME']] = $row['DELETE_RULE'];
        return $snapshot;
    }
}
