<?php
declare(strict_types=1);

// Run against a newly initialized, purpose-built loopback MySQL server only.
$port = filter_var(getenv('ECHOTRACE_BILLING_FIXTURE_PORT'), FILTER_VALIDATE_INT);
$datadir = realpath((string)getenv('ECHOTRACE_BILLING_FIXTURE_DATADIR'));
$root = realpath(sys_get_temp_dir());
if ($port === false || $port < 20000 || $port > 65535 || $datadir === false || $root === false
    || dirname($datadir, 2) !== $root || basename($datadir) !== 'data'
    || !preg_match('/\Aechotrace-billing-[a-f0-9]{32}\z/', basename(dirname($datadir)))) {
    throw new RuntimeException('A new isolated billing fixture is required.');
}

function expect(bool $condition, string $message): void
{
    $GLOBALS['billing_assertion_count'] = ($GLOBALS['billing_assertion_count'] ?? 0) + 1;
    if (!$condition) throw new RuntimeException($message);
}

function expectMysqlError(int $code, callable $command, string $description): void
{
    try {
        $command();
    } catch (PDOException $error) {
        expect((int)($error->errorInfo[1] ?? 0) === $code, $description . ': unexpected MySQL error');
        return;
    }
    throw new RuntimeException($description . ': unexpectedly succeeded');
}

function readSql(string $path): string
{
    $sql = file_get_contents(__DIR__ . '/../database/' . $path);
    if ($sql === false) throw new RuntimeException('Cannot read fixture SQL: ' . $path);
    return $sql;
}

function billingSchema(PDO $db): array
{
    $tables = $db->query("SELECT TABLE_NAME FROM information_schema.TABLES
        WHERE TABLE_SCHEMA = DATABASE() AND LEFT(TABLE_NAME, 8) = 'billing_' ORDER BY TABLE_NAME")
        ->fetchAll(PDO::FETCH_COLUMN);
    $schema = [];
    foreach ($tables as $table) {
        expect(preg_match('/\Abilling_[a-z_]+\z/D', $table) === 1, 'Fixture table name');
        $ddl = $db->query('SHOW CREATE TABLE `' . $table . '`')->fetch(PDO::FETCH_NUM)[1];
        $schema[$table] = preg_replace('/ AUTO_INCREMENT=\d+/', '', $ddl);
    }
    return $schema;
}

function catalog(PDO $db): array
{
    return $db->query('SELECT code, display_name, is_available FROM billing_plans ORDER BY code')->fetchAll();
}

function legacyRows(PDO $db, array $tables): array
{
    $snapshot = [];
    foreach ($tables as $table) {
        $snapshot[$table] = $db->query('SELECT * FROM `' . $table . '` ORDER BY id')->fetchAll();
    }
    return $snapshot;
}

$db = new PDO("mysql:host=127.0.0.1;port=$port;charset=utf8mb4", 'root', '', [
    PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION,
    PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC,
]);
expect(realpath((string)$db->query('SELECT @@datadir')->fetchColumn()) === $datadir, 'Fixture MySQL datadir verified');
expect((int)$db->query('SELECT @@port')->fetchColumn() === $port, 'Fixture MySQL port verified');
$db->exec("SET SESSION time_zone = '+00:00'");

$schemaSql = readSql('echotrace.sql');
$migration = readSql('migrations/20261203_create_billing_foundation.sql');
$seed = readSql('migrations/20261203_seed_billing_plan_identities.sql');
$proofHashMigration = readSql('migrations/20261205_unique_billing_proof_sha256.sql');
expect(str_contains($proofHashMigration, 'uq_bill_proof_sha256')
    && str_contains($proofHashMigration, 'sha256'), 'Additive migration defines the unique proof digest index');
$parts = explode('-- BEGIN BILLING FOUNDATION', $schemaSql);
expect(count($parts) === 2, 'Fresh schema has a single billing section');
$legacySql = $parts[0];

foreach (['billing_fixture_fresh', 'billing_fixture_existing', 'billing_fixture_partial'] as $name) {
    // CREATE without IF NOT EXISTS ensures the test never reuses a fixture database.
    $db->exec('CREATE DATABASE `' . $name . '` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci');
}
$expectedTables = [
    'billing_accounts', 'billing_audit_events', 'billing_change_requests', 'billing_payment_intents',
    'billing_payment_methods', 'billing_payment_proofs', 'billing_payments', 'billing_plan_versions',
    'billing_plans', 'billing_subscription_terms', 'billing_usage_requests', 'billing_usage_windows',
];
// SHOW sorts by MySQL collation. Sort explicitly for a stable comparison.
sort($expectedTables);
$expectedCatalog = [
    ['code' => 'basic_pro', 'display_name' => 'Basic/Pro', 'is_available' => 0],
    ['code' => 'free', 'display_name' => 'Free', 'is_available' => 0],
    ['code' => 'premium_business', 'display_name' => 'Premium/Business', 'is_available' => 0],
];

$db->exec('USE billing_fixture_fresh');
$db->exec($schemaSql);
$fresh = billingSchema($db);
$actualTables = array_keys($fresh);
sort($actualTables);
expect($actualTables === $expectedTables, 'Exactly twelve expected billing tables');
foreach ($fresh as $table => $ddl) {
    expect(str_contains($ddl, 'ENGINE=InnoDB'), $table . ' uses InnoDB');
    if ($table !== 'billing_plans') {
        expect((int)$db->query('SELECT COUNT(*) FROM `' . $table . '`')->fetchColumn() === 0, $table . ' is unseeded');
    }
}
expect(catalog($db) === $expectedCatalog, 'Exactly three unavailable catalog entries');
expect((int)$db->query('SELECT COUNT(*) FROM users')->fetchColumn() === 0, 'Fresh users table remains empty');
echo "PASS fresh import: 12 InnoDB billing tables, 3 unavailable identities, no user or billing activity rows.\n";

$db->exec('USE billing_fixture_existing');
$db->exec($legacySql);
expect(billingSchema($db) === [], 'Existing fixture starts without billing');
$user = $db->prepare('INSERT INTO users (id, username, email, password_hash, role) VALUES (?, ?, ?, ?, ?)');
$user->execute([1, 'fixture-admin', 'fixture-admin@example.test', password_hash(bin2hex(random_bytes(16)), PASSWORD_DEFAULT), 'admin']);
$user->execute([2, 'fixture-user', 'fixture-user@example.test', password_hash(bin2hex(random_bytes(16)), PASSWORD_DEFAULT), 'user']);
$db->exec("INSERT INTO products (id, platform, external_id, title, url) VALUES (1, 'shopee', 'fixture', 'fixture', 'https://example.test/product');
    INSERT INTO reviews (id, product_id, review_text) VALUES (1, 1, 'fixture review');
    INSERT INTO review_analysis (id, review_id) VALUES (1, 1);
    INSERT INTO scan_history (id, user_id, product_id, trust_score, request_id) VALUES (1, 2, 1, 73, 'existing-fixture');
    INSERT INTO reports (id, product_id, scan_history_id) VALUES (1, 1, 1);
    INSERT INTO notifications (id, user_id, scan_id, message) VALUES (1, 2, 1, 'fixture notification');
    INSERT INTO feedback (id, review_id, user_id, reported_label) VALUES (1, 1, 2, 'genuine');
    INSERT INTO ai_logs (id, api_endpoint) VALUES (1, 'fixture');
    INSERT INTO login_logs (id, user_id, status) VALUES (1, 2, 'success')");
$legacyTables = ['users','products','reviews','review_analysis','scan_history','reports','notifications',
                 'feedback','ai_logs','settings','login_logs','initial_admin_provisioning'];
$before = legacyRows($db, $legacyTables);
$removedProofIndex = 0;
$preHashMigration = preg_replace(
    '/^[\t ]*UNIQUE KEY `uq_bill_proof_sha256` \(`sha256`\),[\t ]*\R/m',
    '',
    $migration,
    1,
    $removedProofIndex
);
expect(is_string($preHashMigration) && $removedProofIndex === 1,
    'Legacy migration fixture omits only the new proof-content index');
$db->exec($preHashMigration);
$db->exec($seed);
require_once __DIR__ . '/../backend/config/database.php';
Database::applyBillingMigrations($db);
expect(billingSchema($db) === $fresh && catalog($db) === $expectedCatalog, 'Fresh and migrated billing schema and seed parity');
expect(legacyRows($db, $legacyTables) === $before, 'All existing fixture rows preserved');
echo "PASS existing fixture: 12 legacy table snapshots unchanged, including user password hashes and roles.\n";
echo "PASS parity: all 12 SHOW CREATE TABLE definitions and the three catalog identities match.\n";

$db->exec("UPDATE billing_plans SET display_name = 'Fixture edit' WHERE code = 'free'");
$edited = catalog($db);
Database::applyBillingMigrations($db);
expect(billingSchema($db) === $fresh && catalog($db) === $edited, 'Migration replay preserves existing catalog changes');
expect(legacyRows($db, $legacyTables) === $before, 'Replay preserves legacy rows');
echo "PASS replay: no duplicate catalog rows and existing catalog edit preserved.\n";

$partialPrefix = strstr($migration, 'CREATE TABLE IF NOT EXISTS `billing_payment_intents`', true);
expect(is_string($partialPrefix), 'Partial-migration boundary exists');
$db->exec('USE billing_fixture_partial');
$db->exec($legacySql);
$db->exec($partialPrefix);
expectMysqlError(1824, fn() => $db->exec(
    'CREATE TABLE fixture_failed_step (id INT PRIMARY KEY, ref_id INT,
     FOREIGN KEY (ref_id) REFERENCES fixture_nonexistent_table (id)) ENGINE=InnoDB'
), 'Intentional DDL failure after committed prefix');
expect(count(billingSchema($db)) === 5 && catalog($db) === [], 'Failure leaves five committed DDL steps and no seed');
$db->exec($migration);
$db->exec($seed);
Database::applyBillingMigrations($db);
expect(billingSchema($db) === $fresh && catalog($db) === $expectedCatalog, 'Unedited migration resumes after DDL prefix failure');
echo "PASS partial failure: five committed tables survived; rerun recovered to full parity.\n";

$db->exec('USE billing_fixture_existing');
expectMysqlError(1452, fn() => $db->exec('INSERT INTO billing_accounts (user_id) VALUES (99999)'), 'Missing user rejected');
$db->exec("INSERT INTO billing_accounts (id, user_id) VALUES (1, 1), (2, 2);
    INSERT INTO billing_plan_versions (id, plan_id, version_no, billing_interval)
        SELECT 1, id, 1, 'monthly' FROM billing_plans WHERE code = 'basic_pro';
    INSERT INTO billing_change_requests (id, account_id, requested_plan_version_id, request_type, expected_account_version)
        VALUES (1, 1, 1, 'subscribe', 0);
    INSERT INTO billing_payment_methods (id, rail, reference_namespace, version_no, display_name)
        VALUES (1, 'gcash', 'fixture_scope', 1, 'Fixture method'), (2, 'gcash', 'fixture_scope', 2, 'Fixture revision');
    INSERT INTO billing_payment_intents (id, account_id, change_request_id, plan_version_id, payment_method_id, amount_minor, currency, expires_at)
        VALUES (1, 1, 1, 1, 1, 1, 'PHP', '2099-01-01'), (2, 1, 1, 1, 2, 1, 'PHP', '2099-01-01')");
expectMysqlError(1062, fn() => $db->exec('INSERT INTO billing_accounts (user_id) VALUES (1)'), 'Duplicate user billing account rejected');
expectMysqlError(3819, fn() => $db->exec('UPDATE billing_plan_versions SET is_available=1 WHERE id=1'), 'Incomplete plan cannot be made available');
$db->exec("INSERT INTO billing_plan_versions (id, plan_id, version_no, billing_interval)
    SELECT 2, id, 1, 'monthly' FROM billing_plans WHERE code = 'premium_business'");
expectMysqlError(1452, fn() => $db->exec("INSERT INTO billing_payment_intents
    (account_id, change_request_id, plan_version_id, payment_method_id, amount_minor, currency, expires_at)
    VALUES (1, 1, 2, 1, 1, 'PHP', '2099-01-01')"), 'Quote plan must match the change request');

$payment = 'INSERT INTO billing_payments (account_id,intent_id,payment_method_id,rail,reference_namespace,reference_normalized) VALUES ';
$db->exec($payment . "(1,1,1,'gcash','fixture_scope','fixture_reference')");
expectMysqlError(1062, fn() => $db->exec($payment . "(1,2,2,'gcash','fixture_scope','fixture_reference')"), 'Same reference across method versions rejected');
expectMysqlError(1062, fn() => $db->exec($payment . "(1,1,1,'gcash','fixture_scope','another_reference')"), 'Second payment on same intent rejected');
expectMysqlError(1452, fn() => $db->exec($payment . "(2,2,2,'gcash','fixture_scope','another_reference')"), 'Payment with another account intent rejected');
expectMysqlError(1452, fn() => $db->exec($payment . "(1,2,2,'gcash','wrong_scope','another_reference')"), 'Payment with substituted reference namespace rejected');
expect((int)$db->query('SELECT COUNT(*) FROM billing_subscription_terms')->fetchColumn() === 0, 'Payment fixture created no subscription term');
expect(legacyRows($db, $legacyTables) === $before, 'Constraint probes preserve legacy rows');
$foreignKeys = $db->query("SELECT CONSTRAINT_NAME, DELETE_RULE FROM information_schema.REFERENTIAL_CONSTRAINTS
    WHERE CONSTRAINT_SCHEMA = DATABASE() AND LEFT(TABLE_NAME, 8) = 'billing_'")
    ->fetchAll(PDO::FETCH_KEY_PAIR);
expect(count($foreignKeys) === 17 && !in_array('CASCADE', $foreignKeys, true), '17 billing foreign keys, no cascading deletion');
foreach ([
    'fk_bill_account_user' => 'SET NULL',
    'fk_bill_usage_scan' => 'SET NULL',
    'fk_bill_payment_reviewer' => 'RESTRICT',
    'fk_bill_audit_actor' => 'RESTRICT',
] as $name => $deleteRule) {
    expect(($foreignKeys[$name] ?? '') === $deleteRule,
        $name . ' enforces the intended deletion rule without erasing billing attribution');
}
$indexes = $db->query("SELECT INDEX_NAME, MIN(NON_UNIQUE) AS non_unique,
           GROUP_CONCAT(COLUMN_NAME ORDER BY SEQ_IN_INDEX) AS columns_in_order
    FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=DATABASE()
    AND INDEX_NAME IN ('uq_bill_term_payment','uq_bill_usage_request','idx_bill_payment_queue','idx_bill_usage_recovery')
    GROUP BY INDEX_NAME")->fetchAll(PDO::FETCH_UNIQUE);
foreach ([
    'uq_bill_term_payment' => 'payment_id',
    'uq_bill_usage_request' => 'account_id,request_id',
    'idx_bill_payment_queue' => 'status,created_at,id',
    'idx_bill_usage_recovery' => 'status,reservation_expires_at',
] as $name => $columns) {
    expect(($indexes[$name]['columns_in_order'] ?? '') === $columns, $name . ' column order');
    expect((int)($indexes[$name]['non_unique'] ?? -1) === (str_starts_with($name, 'uq_') ? 0 : 1),
        $name . ' uniqueness');
}
echo "PASS foreign keys and indexes: ownership, provider reference scope, replay, retention, and incomplete-plan guards.\n";
echo 'Fixture checks passed: ' . $GLOBALS['billing_assertion_count'] . PHP_EOL;
