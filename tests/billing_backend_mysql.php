<?php
declare(strict_types=1);

$port = filter_var(getenv('ECHOTRACE_BILLING_FIXTURE_PORT'), FILTER_VALIDATE_INT);
$datadir = realpath((string)getenv('ECHOTRACE_BILLING_FIXTURE_DATADIR'));
$fixtureRoot = realpath(sys_get_temp_dir());
if ($port === false || $port < 20000 || $port > 65535 || $datadir === false || $fixtureRoot === false
    || dirname($datadir, 2) !== $fixtureRoot || basename($datadir) !== 'data'
    || !preg_match('/\Aechotrace-billing-[a-f0-9]{32}\z/', basename(dirname($datadir)))) {
    throw new RuntimeException('A new isolated billing fixture is required.');
}

function check(bool $condition, string $description): void
{
    $GLOBALS['billing_assertion_count'] = ($GLOBALS['billing_assertion_count'] ?? 0) + 1;
    if (!$condition) throw new RuntimeException($description);
}

function capture(string $command, string $root): string
{
    $process = proc_open([$command, 'ls-files', '-z', 'backend', 'router.php'], [1 => ['pipe','w']], $pipes, $root);
    check(is_resource($process), 'Start source inventory');
    $result = stream_get_contents($pipes[1]);
    fclose($pipes[1]);
    check(proc_close($process) === 0 && is_string($result), 'Read source inventory');
    return $result;
}

function freePort(): int
{
    $socket = stream_socket_server('tcp://127.0.0.1:0');
    check(is_resource($socket), 'Allocate loopback PHP port');
    $address = stream_socket_get_name($socket, false);
    fclose($socket);
    return (int)substr((string)$address, strrpos((string)$address, ':') + 1);
}

function handle(int $port, string $route, ?int $user = null, ?array $body = null, bool $multipart = false): CurlHandle
{
    $curl = curl_init("http://127.0.0.1:$port/backend/api/index.php?route=" . $route);
    $headers = [];
    if ($user !== null) $headers[] = 'Authorization: Bearer ' . JWT::generate(['id' => $user, 'role' => 'admin']);
    if ($body !== null) {
        curl_setopt($curl, CURLOPT_POST, true);
        if (!$multipart) $headers[] = 'Content-Type: application/json';
        curl_setopt($curl, CURLOPT_POSTFIELDS, $multipart ? $body : json_encode($body, JSON_THROW_ON_ERROR));
    }
    curl_setopt_array($curl, [CURLOPT_RETURNTRANSFER => true, CURLOPT_HTTPHEADER => $headers,
        CURLOPT_CONNECTTIMEOUT => 3, CURLOPT_TIMEOUT => 18, CURLOPT_NOPROXY => '*']);
    return $curl;
}

function http(CurlHandle $curl, int $expected, string $label): string
{
    $body = curl_exec($curl);
    $status = curl_getinfo($curl, CURLINFO_RESPONSE_CODE);
    check(is_string($body) && $status === $expected, "$label: expected $expected, got $status");
    return $body;
}

function jsonResponse(CurlHandle $curl, int $expected, string $label): array
{
    return json_decode(http($curl, $expected, $label), true, 512, JSON_THROW_ON_ERROR);
}

function fixturePngVariant(string $image): string
{
    static $variant = 0;
    $variant++;
    $decoded = @imagecreatefrompng($image);
    if ($decoded === false) return $image;
    $rgb = hash('sha256', 'billing-proof-fixture-' . $variant, true);
    $color = imagecolorallocate($decoded, ord($rgb[0]), ord($rgb[1]), ord($rgb[2]));
    imagesetpixel($decoded, 0, 0, $color);
    $uploadPath = dirname($image) . '/proof-variant-' . $variant . '.png';
    imagepng($decoded, $uploadPath);
    imagedestroy($decoded);
    return $uploadPath;
}

function validUpload(array $quote, string $reference, string $image): array
{
    $imageInfo = @getimagesize($image);
    $uploadPath = is_array($imageInfo) && ($imageInfo['mime'] ?? null) === 'image/png'
        ? fixturePngVariant($image) : $image;
    return ['intent_id' => (string)$quote['intent_id'], 'payment_method_id' => '1',
        'amount_minor' => $quote['amount_minor'], 'currency' => 'PHP', 'reference' => $reference,
        'proof' => new CURLFile($uploadPath, 'image/png', basename($uploadPath))];
}

function verified(int $paymentId, string $reference): array
{
    return ['payment_id' => $paymentId, 'decision' => 'approve', 'verified' => true,
        'verified_reference' => $reference, 'verified_amount_minor' => '2337',
        'verified_currency' => 'PHP', 'verified_payment_method_id' => 1];
}

$db = new PDO("mysql:host=127.0.0.1;port=$port;charset=utf8mb4", 'root', '', [
    PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION, PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC,
]);
check(realpath((string)$db->query('SELECT @@datadir')->fetchColumn()) === $datadir, 'Fixture MySQL datadir');
check((int)$db->query('SELECT @@port')->fetchColumn() === $port, 'Fixture MySQL port');
$db->exec('CREATE DATABASE billing_fixture_backend');
$db->exec('CREATE DATABASE billing_fixture_scan_policy');
$db->exec('USE billing_fixture_backend');
$root = dirname(__DIR__);
$schema = file_get_contents($root . '/database/echotrace.sql');
$baseSchema = explode('-- BEGIN BILLING FOUNDATION', $schema, 2)[0];
$db->exec($baseSchema);
$scanDb = new PDO("mysql:host=127.0.0.1;port=$port;dbname=billing_fixture_scan_policy;charset=utf8mb4", 'root', '', [
    PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION, PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC,
]);
$scanDb->exec($baseSchema);
$scanDb->prepare('INSERT INTO users (id,username,email,password_hash,role) VALUES (2,?,?,?,\'user\')')
    ->execute(['scan-policy-user', 'scan-policy-user@example.test', password_hash(bin2hex(random_bytes(20)), PASSWORD_DEFAULT)]);
require $root . '/backend/config/database.php';
require_once $root . '/backend/services/ScanQuota.php';
$GLOBALS['fixture_billing_enabled'] = '0';
$missingSchemaLease = (new ScanQuota($db))->reserve(1, 'fixture-before-migrations');
check($missingSchemaLease === null
    && (int)$db->query("SELECT COUNT(*) FROM information_schema.TABLES
        WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME LIKE 'billing_%'")->fetchColumn() === 0,
    'Billing-disabled quota reservation bypasses a missing billing schema without migrating it');
$GLOBALS['fixture_billing_enabled'] = '1';
$missingQuota = null;
try { (new ScanQuota($db))->reserve(1, 'fixture-enabled-before-migrations'); }
catch (BillingProblem $error) { $missingQuota = $error; }
check($missingQuota?->status === 503, 'Enabled quota enforcement fails closed without billing schema');
$GLOBALS['fixture_billing_enabled'] = '0';
require_once dirname(__DIR__) . '/backend/services/BillingService.php';
$billingWithoutSchema = new BillingService($db);
$billingTableCount = (int)$db->query("SELECT COUNT(*) FROM information_schema.TABLES
    WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME LIKE 'billing_%'")->fetchColumn();
check($billingTableCount === 0, 'No billing tables exist before migration');
check($billingWithoutSchema->payments(2, false, 0) === [],
    'Customer payment history is empty without billing schema');
check($billingWithoutSchema->payments(4, true, 0, 'pending') === [],
    'Admin payment queue is empty without billing schema');
check($billingWithoutSchema->overview(0) === [
    'enabled' => false, 'catalog_management_enabled' => false,
    'subscribers' => [], 'next_before' => null, 'plans' => [],
    'versions' => [], 'payment_counts' => [], 'revenue' => [],
], 'Admin overview disables catalog management without billing schema');
$freeWithoutSchema = $billingWithoutSchema->subscription(2);
check(($freeWithoutSchema['current']['code'] ?? null) === 'free'
    && (int)($freeWithoutSchema['current']['price_minor'] ?? -1) === 0
    && ($freeWithoutSchema['quota']['limit'] ?? null) === 20,
    'Subscription status falls back to Free with the explicit default monthly quota without billing tables');

$db->exec("CREATE TABLE billing_plans (id BIGINT PRIMARY KEY, code VARCHAR(24) NOT NULL) ENGINE=InnoDB");
$db->exec("INSERT INTO billing_plans (id,code) VALUES (1,'partial-fixture')");
$GLOBALS['fixture_billing_enabled'] = '0';
check((new ScanQuota($db))->reserve(1, 'fixture-disabled-partial-schema') === null,
    'Billing-disabled quota reservation bypasses a partial billing schema');
$GLOBALS['fixture_billing_enabled'] = '1';
$partialQuota = null;
try { (new ScanQuota($db))->reserve(1, 'fixture-enabled-partial-schema'); }
catch (BillingProblem $error) { $partialQuota = $error; }
check($partialQuota?->status === 503, 'Enabled quota enforcement fails closed for a partial billing schema');
$GLOBALS['fixture_billing_enabled'] = '0';
$partialTableCount = (int)$db->query("SELECT COUNT(*) FROM information_schema.TABLES
    WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME LIKE 'billing_%'")->fetchColumn();
$partialRowsBefore = (int)$db->query('SELECT COUNT(*) FROM billing_plans')->fetchColumn();
check($partialTableCount === 1, 'Partial billing schema fixture contains only one table');
check($billingWithoutSchema->payments(2, false, 0) === []
    && $billingWithoutSchema->payments(4, true, 0, 'pending') === [],
    'Customer and admin payment queues fail closed for incomplete billing schema');
check($billingWithoutSchema->overview(0)['catalog_management_enabled'] === false,
    'Admin catalog management stays disabled for incomplete billing schema');
$partialCatalogError = null;
try {
    $billingWithoutSchema->savePlan(4, ['action' => 'create', 'display_name' => 'Must not persist', 'available' => true]);
} catch (BillingProblem $error) {
    $partialCatalogError = $error;
}
check($partialCatalogError?->status === 503
    && (int)$db->query('SELECT COUNT(*) FROM billing_plans')->fetchColumn() === $partialRowsBefore
    && (int)$db->query("SELECT COUNT(*) FROM information_schema.TABLES
        WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME LIKE 'billing_%'")->fetchColumn() === $partialTableCount,
    'Catalog writes reject incomplete schema without changing fixture data');
$db->exec('DROP TABLE billing_plans');
Database::applyBillingMigrations($db);
Database::applyBillingMigrations($db);
check((int)$db->query('SELECT COUNT(*) FROM billing_plans')->fetchColumn() === 3, 'CLI migration bootstrap replay');
$db->exec("ALTER TABLE billing_payments DROP FOREIGN KEY fk_bill_payment_reviewer");
$db->exec("ALTER TABLE billing_payments ADD CONSTRAINT fk_bill_payment_reviewer
    FOREIGN KEY (reviewer_user_id) REFERENCES users (id) ON DELETE SET NULL");
$db->exec("ALTER TABLE billing_audit_events DROP FOREIGN KEY fk_bill_audit_actor");
Database::applyBillingMigrations($db);
$actorRules = $db->query("SELECT CONSTRAINT_NAME,DELETE_RULE FROM information_schema.REFERENTIAL_CONSTRAINTS
    WHERE CONSTRAINT_SCHEMA=DATABASE() AND CONSTRAINT_NAME IN ('fk_bill_payment_reviewer','fk_bill_audit_actor')")
    ->fetchAll(PDO::FETCH_KEY_PAIR);
check(($actorRules['fk_bill_payment_reviewer'] ?? '') === 'RESTRICT'
    && ($actorRules['fk_bill_audit_actor'] ?? '') === 'RESTRICT',
    'Actor migration repairs an old rule and recovers when the second constraint is missing');
$db->exec('ALTER TABLE billing_payment_proofs DROP INDEX uq_bill_proof_sha256');
Database::applyBillingMigrations($db);
check((int)$db->query("SELECT COUNT(*) FROM information_schema.STATISTICS
    WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='billing_payment_proofs'
      AND INDEX_NAME='uq_bill_proof_sha256' AND NON_UNIQUE=0 AND COLUMN_NAME='sha256'")->fetchColumn() === 1,
    'Proof hash migration restores its unique index after a partial schema state');
check((int)$db->query('SELECT COUNT(*) FROM billing_plan_versions')->fetchColumn() === 0, 'No real price configuration');
foreach ([1=>'admin', 2=>'user', 3=>'user', 4=>'admin', 5=>'user', 9=>'user', 10=>'user', 11=>'user', 12=>'user', 13=>'user',
    14=>'user', 15=>'user', 16=>'user'] as $id => $role) {
    $stmt = $db->prepare('INSERT INTO users (id,username,email,password_hash,role) VALUES (?,?,?,?,?)');
    $stmt->execute([$id,"fixture$id","fixture$id@example.test",password_hash(bin2hex(random_bytes(20)), PASSWORD_DEFAULT),$role]);
}
$db->exec("CREATE TABLE email_verification_challenges (
    id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,user_id INT NOT NULL,otp_hash VARCHAR(255) NOT NULL,
    expires_at DATETIME NOT NULL,attempt_count TINYINT DEFAULT 0,is_used TINYINT DEFAULT 0,
    is_invalidated TINYINT DEFAULT 0,created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    KEY idx_evc_user(user_id),KEY idx_evc_expires(expires_at),
    CONSTRAINT fk_fixture_otp_user FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB");
$db->exec("INSERT INTO email_verification_challenges(user_id,otp_hash,expires_at) VALUES (2,'fixture-hash',DATE_ADD(UTC_TIMESTAMP(),INTERVAL 10 MINUTE))");
$otpSql = file_get_contents($root . '/database/migrations/20261124_add_otp_purpose.sql');
check(is_string($otpSql), 'Read repeat-safe OTP SQL migration');
$applyOtpSql = static function () use ($db, $otpSql): void {
    $sql = preg_replace('/^\h*--[^\r\n]*/m', '', $otpSql);
    foreach (explode(';', (string)$sql) as $statement) {
        if (trim($statement) !== '') $db->exec($statement);
    }
};
$applyOtpSql();
$otpState = $db->query("SELECT purpose,otp_hash FROM email_verification_challenges WHERE id=1")->fetch(PDO::FETCH_ASSOC);
check($otpState === ['purpose'=>'registration','otp_hash'=>'fixture-hash'], 'OTP SQL adds purpose without changing existing challenge data');
$applyOtpSql();
$db->exec('ALTER TABLE email_verification_challenges DROP INDEX idx_user_purpose_active');
$applyOtpSql();
require_once $root . '/backend/services/OtpPurposeMigration.php';
$db->exec('ALTER TABLE email_verification_challenges DROP INDEX idx_user_purpose_active');
OtpPurposeMigration::apply($db);
OtpPurposeMigration::apply($db);
$otpIndexParts = $db->query("SELECT COLUMN_NAME,NON_UNIQUE FROM information_schema.STATISTICS
    WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='email_verification_challenges'
      AND INDEX_NAME='idx_user_purpose_active' ORDER BY SEQ_IN_INDEX")->fetchAll(PDO::FETCH_ASSOC);
check(array_column($otpIndexParts,'COLUMN_NAME') === ['user_id','purpose','is_used','is_invalidated','expires_at']
    && count(array_unique(array_map('intval',array_column($otpIndexParts,'NON_UNIQUE')))) === 1
    && (int)$otpIndexParts[0]['NON_UNIQUE'] === 1
    && $db->query("SELECT purpose,otp_hash FROM email_verification_challenges WHERE id=1")->fetch(PDO::FETCH_ASSOC) === $otpState,
    'OTP PHP and SQL migrations are repeat-safe, repair a missing index independently, and preserve challenge rows');
$db->exec("INSERT INTO products (id, platform, external_id, title, url)
    VALUES (1,'shopee','fixture','Fixture','https://example.test/');
    INSERT INTO reviews (id,product_id,review_text) VALUES (1,1,'Fixture review');
    INSERT INTO scan_history (id,user_id,product_id,trust_score,request_id) VALUES (1,2,1,75,'fixture');
    INSERT INTO reports (id,product_id,scan_history_id) VALUES (1,1,1)");
$legacy = static function () use ($db): array {
    $tables = ['users','products','reviews','scan_history','reports'];
    return array_map(static fn($t) => $db->query('SELECT * FROM ' . $t . ' ORDER BY id')->fetchAll(), $tables);
};

$fixture = dirname($datadir);
$app = $fixture . '/api-copy';
$privateDir = $fixture . '/private-proofs';
check(mkdir($app) && mkdir($privateDir, 0700), 'New isolated app and private proof directories');
$files = explode("\0", capture('git', $root));
$files = array_merge($files, ['backend/controllers/BillingController.php', 'backend/services/BillingService.php',
    'backend/services/BillingProofStore.php', 'backend/services/BillingProblem.php',
    'backend/services/SubscriptionEntitlements.php', 'backend/services/ScanQuota.php',
    'backend/services/OtpPurposeMigration.php',
    'backend/services/BillingMigrations.php', 'database/migrations/20261203_create_billing_foundation.sql',
    'database/migrations/20261203_seed_billing_plan_identities.sql',
    'database/migrations/20261204_restrict_billing_actor_deletion.sql',
    'database/migrations/20261205_unique_billing_proof_sha256.sql']);
foreach (array_unique(array_filter($files)) as $relative) {
    $directory = dirname($app . '/' . $relative);
    if (!is_dir($directory)) mkdir($directory, 0700, true);
    check(copy($root . '/' . $relative, $app . '/' . $relative), 'Copy isolated source');
}
check(mkdir($app . '/frontend'), 'Isolated document root');
$testUi = getenv('ECHOTRACE_BILLING_FIXTURE_UI') === '1';
if ($testUi) {
    foreach (['index.html', 'css/tailwind.css', 'css/style.css', 'js/api.js', 'js/auth.js', 'js/charts.js',
        'js/review-parser.js', 'js/app.js', 'js/billing.js', 'js/admin-billing.js'] as $relative) {
        $target = $app . '/frontend/' . $relative;
        if (!is_dir(dirname($target))) mkdir(dirname($target), 0700, true);
        check(copy($root . '/frontend/' . $relative, $target), 'Copy isolated frontend: ' . $relative);
    }
}

$secret = bin2hex(random_bytes(32));
$fixtureServerConfig = $fixture . '/billing-server-config.json';
$billingFixtureRouter = $app . '/billing-fixture-router.php';
check(file_put_contents($billingFixtureRouter, <<<'PHP'
<?php
$configFile = getenv('ECHOTRACE_BILLING_FIXTURE_CONFIG_FILE');
$configJson = is_string($configFile) ? @file_get_contents($configFile) : false;
$config = is_string($configJson) ? json_decode($configJson, true) : null;
if (!is_array($config)
    || !in_array($config['billing_enabled'] ?? null, ['0', '1'], true)
    || !in_array($config['database_name'] ?? null, ['billing_fixture_backend', 'billing_fixture_scan_policy'], true)
    || !is_string($config['proof_directory'] ?? null)
    || !is_string($config['paid_features'] ?? null)) {
    http_response_code(503);
    exit;
}
require_once __DIR__ . '/backend/config/env.php';
foreach ([
    'ECHOTRACE_BILLING_ENABLED' => $config['billing_enabled'],
    'ECHOTRACE_DB_NAME' => $config['database_name'],
    'ECHOTRACE_BILLING_PROOF_DIR' => $config['proof_directory'],
    'ECHOTRACE_BILLING_PAID_FEATURES' => $config['paid_features'],
] as $name => $value) {
    putenv($name . '=' . $value);
    $_ENV[$name] = $value;
    $_SERVER[$name] = $value;
    EchoTraceEnv::set($name, $value);
}
return require __DIR__ . '/router.php';
PHP
) !== false, 'Write disposable billing-control router');
function echotrace_env(string $name, mixed $default = null): mixed
{
    if ($name === 'ECHOTRACE_JWT_SECRET') return $GLOBALS['secret'];
    if ($name === 'ECHOTRACE_BILLING_ENABLED' && isset($GLOBALS['fixture_billing_enabled'])) {
        return $GLOBALS['fixture_billing_enabled'];
    }
    return $default;
}
require $app . '/backend/middleware/JWT.php';

$first = freePort();
$second = freePort();
while ($second === $first) $second = freePort();
$aiPort = freePort();
while (in_array($aiPort, [$first,$second], true)) $aiPort = freePort();
$configure = static function (bool $enabled, ?string $proofDirectory = null, string $features = '',
    string $databaseName = 'billing_fixture_backend') use ($app,$port,$privateDir,$secret,$first,$second,$aiPort,$fixtureServerConfig): void {
    if (!in_array($databaseName, ['billing_fixture_backend','billing_fixture_scan_policy'], true)) {
        throw new InvalidArgumentException('Unexpected disposable database name.');
    }
    $billingEnabled = $enabled ? '1' : '0';
    $proofDirectory ??= $privateDir;
    file_put_contents($app . '/.env', "ECHOTRACE_FORCE_ENV_FILE=1\n"
        . "ECHOTRACE_DB_HOST=127.0.0.1;port=$port\nECHOTRACE_DB_NAME=$databaseName\n"
        . "ECHOTRACE_DB_USER=root\nECHOTRACE_DB_PASSWORD=\nECHOTRACE_JWT_SECRET=$secret\n"
        . "ECHOTRACE_BILLING_PROOF_DIR=\"$proofDirectory\"\n"
        . "ECHOTRACE_AI_URL=http://127.0.0.1:$aiPort\nECHOTRACE_SERVICE_KEY=$secret\n"
        . "ECHOTRACE_BILLING_PAID_FEATURES=$features\n"
        . "ECHOTRACE_ALLOWED_ORIGINS=http://127.0.0.1:$first,http://127.0.0.1:$second\n"
        . "ECHOTRACE_BILLING_ENABLED=$billingEnabled\n");
    $runtimeConfig = json_encode([
        'billing_enabled' => $billingEnabled,
        'database_name' => $databaseName,
        'proof_directory' => $proofDirectory,
        'paid_features' => $features,
    ], JSON_THROW_ON_ERROR);
    if (file_put_contents($fixtureServerConfig, $runtimeConfig, LOCK_EX) !== strlen($runtimeConfig)) {
        throw new RuntimeException('Could not update disposable server configuration.');
    }
};
$configure(false);
$servers = [];
try {
    check(copy(__DIR__ . '/fixtures/billing_mock_ai.php', $fixture . '/billing_mock_ai.php'), 'Copy isolated mock AI');
    foreach ([$first,$second,$aiPort] as $serverPort) {
        $serverRoot = $serverPort === $aiPort ? $fixture : $app;
        $publicRoot = $serverPort === $aiPort ? $fixture : 'frontend';
        $router = $serverPort === $aiPort ? 'billing_mock_ai.php' : 'billing-fixture-router.php';
        $log = $fixture . "/billing-php-$serverPort.log";
        $process = proc_open([PHP_BINARY, '-d', "sys_temp_dir=$fixture", '-d', 'upload_max_filesize=2M',
            '-d', 'post_max_size=3M', '-S', "127.0.0.1:$serverPort", '-t', $publicRoot, $router],
            [0=>['pipe','r'], 1=>['file',$log,'a'], 2=>['file',$log,'a']], $pipes, $serverRoot,
        array_merge(getenv(), ['ECHOTRACE_BILLING_ENABLED' => '0',
                'ECHOTRACE_BILLING_FIXTURE_CONFIG_FILE' => $fixtureServerConfig,
                'ECHOTRACE_BILLING_PAID_FEATURES' => '', 'ECHOTRACE_FIXTURE_AI_KEY' => $secret]));
        check(is_resource($process), 'Start isolated PHP server');
        $servers[] = $process;
        fclose($pipes[0]);
        $deadline = microtime(true) + 8;
        do {
            $running = proc_get_status($process)['running'];
            $ready = is_file($log) && str_contains((string)file_get_contents($log), "127.0.0.1:$serverPort) started");
            if (!$ready) usleep(40000);
        } while ($running && !$ready && microtime(true) < $deadline);
        check($running && $ready, 'PHP server listening on expected port');
    }

    $route = 'billing/';
    $admin = 'admin/billing/';

    // Exercise the real scan API routes against a separate legacy schema with
    // no billing tables. Both direct/extension scans and manual review scans
    // must reach the existing AI and persistence flow while billing is off.
    $configure(false, null, '', 'billing_fixture_scan_policy');
    $extensionPayload = static fn(string $id, string $review): array => [
        'client_scan_id' => $id, 'platform' => 'shopee', 'title' => 'Disabled billing fixture',
        'external_id' => $id, 'url' => 'https://example.test/' . $id,
        'reviews' => [['text' => $review, 'author' => 'Fixture', 'rating' => 5]],
    ];
    $extensionScan = jsonResponse(handle($first, 'scan', 2,
        $extensionPayload('fixture-ext-no-billing-schema', 'Works with no billing tables')),
        200, 'Extension scan succeeds without billing schema while billing is disabled');
    check(($extensionScan['success'] ?? false) === true, 'Extension scan uses the established scan flow');
    $manualScan = jsonResponse(handle($first, 'scan/manual-reviews', 2, [
        'source' => 'manual_paste', 'reviews' => [['text' => 'Manual scan with no billing tables']],
        'metadata' => ['title' => 'Manual disabled billing fixture'],
    ]), 200, 'Manual review scan succeeds without billing schema while billing is disabled');
    check(($manualScan['success'] ?? false) === true, 'Manual review scan uses the established scan flow');
    check((int)$scanDb->query("SELECT COUNT(*) FROM information_schema.TABLES
        WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME LIKE 'billing_%'")->fetchColumn() === 0,
        'Disabled scans did not create billing tables');

    $scanDb->exec("CREATE TABLE billing_plans (id BIGINT PRIMARY KEY, code VARCHAR(24) NOT NULL) ENGINE=InnoDB");
    $configure(false, null, '', 'billing_fixture_scan_policy');
    $partialDisabledScan = jsonResponse(handle($first, 'scan', 2,
        $extensionPayload('fixture-ext-partial-billing-schema', 'Works with partial billing tables')),
        200, 'Extension scan succeeds with partial billing schema while billing is disabled');
    check(($partialDisabledScan['success'] ?? false) === true, 'Partial schema does not change disabled scan behavior');

    $aiLog = $fixture . '/mock-ai-calls.log';
    $aiCallCount = static fn(): int => is_file($aiLog) ? count(file($aiLog, FILE_IGNORE_NEW_LINES)) : 0;
    $beforeRejectedScans = $aiCallCount();
    $configure(true, null, '', 'billing_fixture_scan_policy');
    $missingSchemaScan = jsonResponse(handle($first, 'scan', 2,
        $extensionPayload('fixture-ext-enabled-no-schema', 'Must not reach AI without quota schema')),
        503, 'Enabled extension scan fails closed without billing schema');
    check(($missingSchemaScan['error_code'] ?? '') === 'scan_quota_unavailable',
        'Missing quota schema returns the safe unavailable response');
    $partialSchemaScan = jsonResponse(handle($first, 'scan/manual-reviews', 2, [
        'source' => 'manual_paste', 'reviews' => [['text' => 'Must not reach AI with partial schema']],
        'metadata' => ['title' => 'Partial schema fail closed'],
    ]), 503, 'Enabled manual scan fails closed with partial billing schema');
    check(($partialSchemaScan['error_code'] ?? '') === 'scan_quota_unavailable'
        && $aiCallCount() === $beforeRejectedScans,
        'Enabled missing/partial schema requests are rejected before AI analysis');
    $configure(false);

    $db->exec('RENAME TABLE billing_payment_proofs TO billing_payment_proofs_schema_probe');
    try {
        $configure(false);
        $customerHistory = jsonResponse(handle($first, $route . 'payments', 2), 200,
            'Customer payment history endpoint tolerates incomplete schema');
        $adminQueue = jsonResponse(handle($first, $admin . 'payments', 4), 200,
            'Admin payment queue endpoint tolerates incomplete schema');
        $adminOverview = jsonResponse(handle($first, $admin . 'overview', 4), 200,
            'Admin overview endpoint tolerates incomplete schema');
        check(($customerHistory['payments'] ?? null) === [] && ($adminQueue['payments'] ?? null) === [],
            'Missing-schema HTTP history responses are empty');
        check(($adminOverview['catalog_management_enabled'] ?? null) === false
            && ($adminOverview['plans'] ?? null) === [] && ($adminOverview['revenue'] ?? null) === [],
            'Missing-schema HTTP overview disables catalog controls');
        $subscription = jsonResponse(handle($first, $route . 'subscription', 2), 200,
            'Subscription status uses Free fallback without billing account');
        check(($subscription['current']['code'] ?? null) === 'free',
            'Missing-schema HTTP subscription reports Free');
        $customerProof = handle($first, $route . 'proof', 2);
        curl_setopt($customerProof, CURLOPT_URL,
            "http://127.0.0.1:$first/backend/api/index.php?route=billing/proof&id=1");
        http($customerProof, 503, 'Customer proof endpoint fails closed without schema');
        $adminProof = handle($first, $admin . 'proof', 4);
        curl_setopt($adminProof, CURLOPT_URL,
            "http://127.0.0.1:$first/backend/api/index.php?route=admin/billing/proof&id=1");
        http($adminProof, 503, 'Admin proof endpoint fails closed without schema');
        http(handle($first, $admin . 'plan', 4, ['action' => 'create', 'display_name' => 'Must not persist', 'available' => true]),
            503, 'Admin catalog write fails closed without schema');
    } finally {
        $db->exec('RENAME TABLE billing_payment_proofs_schema_probe TO billing_payment_proofs');
    }
    $quoteInput = ['plan_version_id' => 1, 'payment_method_id' => 1, 'amount_minor' => 1,
        'quota' => 99999, 'duration' => 99999, 'entitlements' => ['forged' => true]];
    http(handle($first, $route . 'subscription'), 401, 'Unauthenticated subscription');
    http(handle($first, $admin . 'payments', 2), 403, 'JWT admin claim does not override database role');
    http(handle($first, $route . 'quote', 2, $quoteInput), 503, 'Billing disabled by default');

    $configure(true, $app . '/frontend');
    http(handle($first, $route . 'quote', 2, $quoteInput), 503, 'Public proof directory refused');
    $configure(true);
    $cookie = handle($first, $route . 'quote', null, $quoteInput);
    curl_setopt($cookie, CURLOPT_COOKIE, 'echotrace_token=' . JWT::generate(['id' => 2]));
    http($cookie, 403, 'Cookie-authenticated mutation without Origin');
    $sessionCookie = 'echotrace_token=' . JWT::generate(['id' => 2]);
    $cookieRead = handle($first, 'auth/profile');
    curl_setopt($cookieRead, CURLOPT_COOKIE, $sessionCookie);
    http($cookieRead, 200, 'Cookie-authenticated profile read remains available');

    $asCookie = static function (string $route, ?array $body, ?string $origin = null) use ($first, $sessionCookie): CurlHandle {
        $request = handle($first, $route, null, $body);
        curl_setopt($request, CURLOPT_COOKIE, $sessionCookie);
        $headers = ['Content-Type: application/json'];
        if ($origin !== null) $headers[] = 'Origin: ' . $origin;
        curl_setopt($request, CURLOPT_HTTPHEADER, $headers);
        return $request;
    };
    $trustedOrigin = "http://127.0.0.1:$first";
    http($asCookie('rag/query', ['query' => 'Fixture proof']), 403, 'Non-billing cookie write without Origin refused');
    http($asCookie('rag/query', ['query' => 'Fixture proof'], 'https://untrusted.example.test'), 403,
        'Non-billing cookie write from untrusted Origin refused');
    http($asCookie('rag/query', ['query' => 'Fixture proof'], $trustedOrigin), 200,
        'Non-billing cookie write from trusted Origin allowed');
    http($asCookie('auth/logout', null), 405, 'Logout cannot mutate session via GET');
    http($asCookie('auth/logout', [], 'https://untrusted.example.test'), 403, 'Untrusted Origin cannot clear the session');
    http($asCookie('auth/logout', [], $trustedOrigin), 200, 'Same-origin logout remains available');
    $origin = handle($first, $route . 'quote', 2, $quoteInput);
    curl_setopt($origin, CURLOPT_HTTPHEADER, [
        'Authorization: Bearer ' . JWT::generate(['id' => 2]),
        'Content-Type: application/json',
        'Origin: https://untrusted.example.test',
    ]);
    http($origin, 403, 'Browser mutation from untrusted origin');
    $before = $legacy(); // Snapshot after the existing API's ordinary schema compatibility check.
    $unconfiguredQuote = handle($first, $route . 'quote', 2, $quoteInput);
    $unconfiguredBody = curl_exec($unconfiguredQuote);
    $unconfiguredStatus = curl_getinfo($unconfiguredQuote, CURLINFO_RESPONSE_CODE);
    $unconfiguredPayload = is_string($unconfiguredBody) ? json_decode($unconfiguredBody, true) : null;
    $unconfiguredError = is_array($unconfiguredPayload) ? ($unconfiguredPayload['error'] ?? null) : null;
    $unconfiguredFailureKind = match ($unconfiguredError) {
        'Billing operations are currently disabled.' => 'billing-disabled',
        'Billing is temporarily unavailable.' => 'server-error',
        'Private payment proof storage is unavailable.' => 'private-proof-store-unavailable',
        'Payment proofs require a dedicated private directory.' => 'proof-directory-not-private',
        'The plan version or payment method is unavailable.' => 'unconfigured-plan',
        default => 'other-response',
    };
    $apiLog = @file_get_contents($fixture . "/billing-php-$first.log");
    $serverErrorClass = '';
    if (is_string($apiLog) && preg_match_all('/EchoTrace billing request failed \(([A-Za-z0-9_\\\\]+)\)\./', $apiLog, $serverErrors)) {
        $serverErrorClass = (string)end($serverErrors[1]);
    }
    $proofStoreReadiness = implode(',', [
        'dir=' . (is_dir($privateDir) ? '1' : '0'),
        'read=' . (is_readable($privateDir) ? '1' : '0'),
        'write=' . (is_writable($privateDir) ? '1' : '0'),
        'gd=' . (extension_loaded('gd') ? '1' : '0'),
        'finfo=' . (class_exists('finfo') ? '1' : '0'),
    ]);
    check(is_string($unconfiguredBody) && $unconfiguredStatus === 422,
        'Unconfigured plan unavailable: expected 422, got ' . $unconfiguredStatus . ' (' . $unconfiguredFailureKind
            . ($serverErrorClass !== '' ? ', ' . $serverErrorClass : '') . '; ' . $proofStoreReadiness . ')');
    $db->exec("UPDATE billing_plans SET is_available=1 WHERE code='basic_pro';
        INSERT INTO billing_plan_versions (id,plan_id,version_no,billing_interval,price_minor,currency,scan_limit,quota_window,entitlements_json,is_available)
            SELECT 1,id,1,'monthly',2337,'PHP',3,'monthly','{}',1 FROM billing_plans WHERE code='basic_pro';
        INSERT INTO billing_payment_methods (id,rail,reference_namespace,version_no,display_name,instructions,is_available)
            VALUES (1,'gcash','fixture-only',1,'Fixture method','Synthetic fixture instructions',1)");
    $quote = static fn(int $user, array $data = []) => jsonResponse(
        handle($first, 'billing/quote', $user, $data ?: $quoteInput), 201, 'Valid quote');
    $submit = static fn(int $user, array $details, int $status, string $label) =>
        jsonResponse(handle($first, 'billing/submit', $user, $details, true), $status, $label);

    http(handle($first, $route . 'quote', 2, ['plan_version_id'=>999, 'payment_method_id'=>1]), 422, 'Forged plan ID');
    $expired = $quote(2);
    $db->exec('UPDATE billing_payment_intents SET expires_at=UTC_TIMESTAMP(6)-INTERVAL 1 SECOND WHERE id=' . (int)$expired['intent_id']);
    $order = $quote(2);
    check($order['amount_minor'] === '2337' && $order['currency'] === 'PHP'
        && !array_key_exists('quota', $order), 'Server prices quote and discards forged entitlement fields');

    $png = $fixture . '/proof.png';
    $jpeg = $fixture . '/proof.jpg';
    $bad = $fixture . '/bad.png';
    $image = imagecreatetruecolor(32, 24);
    imagepng($image, $png);
    imagejpeg($image, $jpeg);
    file_put_contents($bad, 'not an image');
    $image = null;
    // Insert a harmless PNG text chunk. GD must strip it on re-encode.
    $original = file_get_contents($png);
    $chunk = "tEXtfixture\0metadata-marker";
    file_put_contents($png, substr($original, 0, -12) . pack('N', strlen($chunk) - 4) . $chunk
        . pack('N', crc32($chunk)) . substr($original, -12));
    $submit(2, validUpload($expired, 'REFEXPIRED', $png), 409, 'Expired intent');
    $payload = validUpload($order, 'ref-duplicate', $png);
    $submit(3, $payload, 404, 'Cross-user submission');
    $forged = $payload;
    $forged['amount_minor'] = '1';
    $submit(2, $forged, 422, 'Forged amount');
    $forged = $payload;
    $forged['payment_method_id'] = '9';
    $submit(2, $forged, 422, 'Forged method');
    $forged = validUpload($order, 'ref-duplicate', $bad);
    $submit(2, $forged, 422, 'Disguised image');
    file_put_contents($bad, substr($original, 0, -12));
    $submit(2, validUpload($order, 'ref-duplicate', $bad), 422, 'Truncated PNG');

    $payment = (int)$submit(2, $payload, 201, 'Valid payment')['payment_id'];
    $submit(2, $payload, 409, 'Duplicate submission');
    $reuseQuote = $quote(3);
    $reusePayload = array_replace($payload, ['intent_id' => (string)$reuseQuote['intent_id'],
        'reference' => 'REF-CONTENT-REUSE']);
    $proofFilesBeforeReuse = count(glob($privateDir . '/*') ?: []);
    $reuseResponse = $submit(3, $reusePayload, 409, 'Identical proof cannot be reused by another payment');
    check(str_contains((string)($reuseResponse['error'] ?? ''), 'proof has already been submitted')
        && count(glob($privateDir . '/*') ?: []) === $proofFilesBeforeReuse,
        'Cross-payment duplicate proof returns a specific conflict and removes only its unreferenced upload');
    $other = $quote(3);
    $submit(3, validUpload($other, ' REF-DUPLICATE ', $png), 409, 'Normalized duplicate reference');

    $raceQuoteA = $quote(10);
    $raceQuoteB = $quote(11);
    $raceUploadA = validUpload($raceQuoteA, 'REF-PROOF-RACE-A', $png);
    $raceUploadB = array_replace($raceUploadA, ['intent_id' => (string)$raceQuoteB['intent_id'],
        'reference' => 'REF-PROOF-RACE-B']);
    $proofRace = curl_multi_init();
    $proofRaceRequests = [
        handle($first, $route . 'submit', 10, $raceUploadA, true),
        handle($second, $route . 'submit', 11, $raceUploadB, true),
    ];
    foreach ($proofRaceRequests as $request) curl_multi_add_handle($proofRace, $request);
    do {
        $multiResult = curl_multi_exec($proofRace, $running);
        check($multiResult === CURLM_OK, 'Concurrent duplicate-proof requests execute');
        if ($running && curl_multi_select($proofRace, 1) === -1) usleep(10000);
    } while ($running);
    $proofRaceStatuses = [];
    $proofRaceBodies = [];
    foreach ($proofRaceRequests as $request) {
        check(curl_errno($request) === 0, 'Concurrent proof requests complete');
        $proofRaceStatuses[] = curl_getinfo($request, CURLINFO_RESPONSE_CODE);
        $proofRaceBodies[] = (string)curl_multi_getcontent($request);
        curl_multi_remove_handle($proofRace, $request);
    }
    curl_multi_close($proofRace);
    sort($proofRaceStatuses);
    $proofRaceRows = (int)$db->query("SELECT COUNT(*) FROM billing_payments
        WHERE reference_normalized IN ('REF-PROOF-RACE-A','REF-PROOF-RACE-B')")->fetchColumn();
    $proofRaceProofs = (int)$db->query("SELECT COUNT(*) FROM billing_payment_proofs f
        JOIN billing_payments p ON p.id=f.payment_id
        WHERE p.reference_normalized IN ('REF-PROOF-RACE-A','REF-PROOF-RACE-B')")->fetchColumn();
    check($proofRaceStatuses === [201,409] && $proofRaceRows === 1 && $proofRaceProofs === 1,
        'Concurrent cross-account identical proof submissions create one payment and one proof');
    $proofRaceResponses = array_map(static fn(string $body): array => json_decode($body, true) ?: [], $proofRaceBodies);
    check(count(array_filter($proofRaceResponses, static fn(array $body): bool =>
        str_contains((string)($body['error'] ?? ''), 'proof has already been submitted'))) === 1,
        'Concurrent duplicate-proof loser receives the specific proof-reuse conflict');
    http(handle($first, $route . "proof&id=$payment", 3), 404, 'Cross-user proof');
    http(handle($first, $route . "proof&id=$payment", 1), 404, 'Admin owner endpoint does not bypass ownership');
    http(handle($first, $admin . "proof&id=$payment", 3), 403, 'Non-admin proof access');
    $history = jsonResponse(handle($first, $route . 'payments', 3), 200, 'Cross-user payment history');
    check($history['payments'] === [], 'Payment history isolated by owner');
    $download = http(handle($first, $route . "proof&id=$payment", 2), 200, 'Owner proof download');
    check(getimagesizefromstring($download)['mime'] === 'image/png' && !str_contains($download, 'metadata-marker'), 'PNG re-encoding removed metadata');
    http(handle($first, $admin . "proof&id=$payment", 1), 200, 'Admin proof download');
    $pending = jsonResponse(handle($first,$route.'subscription',2),200,'Pending access');
    check($pending['current']['code'] === 'free' && $pending['quota']['limit'] === 20
        && $pending['pending_changes'][0]['request_type'] === 'subscribe', 'Pending stays Free and is visible');
    $configure(true, null, 'rag_query');
    http(handle($first, 'rag/query', 2, ['query'=>'fixture']), 403, 'Pending payment cannot grant a paid feature');
    $configure(true);
    echo "PASS disabled/unconfigured billing, authentication, origins/storage isolation, pricing, ownership, expiry, duplicate payments/references and private proof.\n";

    $self = $quote(1);
    $selfId = (int)$submit(1, validUpload($self, 'REFADMIN', $jpeg), 201, 'Admin-owned JPEG payment')['payment_id'];
    check(getimagesizefromstring(http(handle($first, $route . "proof&id=$selfId", 1), 200, 'JPEG proof'))['mime'] === 'image/jpeg',
        'JPEG detected and re-encoded despite claimed PNG');
    http(handle($first, $admin . 'decision', 1, verified($selfId, 'REFADMIN')), 403, 'Self-approval');
    http(handle($first, $admin . 'decision', 4, ['payment_id'=>$selfId,'decision'=>'reject','reason'=>'  ']), 422, 'Missing rejection reason');
    http(handle($first, $admin . 'decision', 4, ['payment_id'=>$selfId,'decision'=>'reject','reason'=>'Fixture reason']), 200, 'Rejection');
    check((int)$db->query("SELECT COUNT(*) FROM billing_subscription_terms WHERE payment_id=$selfId")->fetchColumn() === 0, 'No term for rejection');
    http(handle($first, $admin . 'decision', 1, verified($payment, 'WRONGREF')), 422, 'Bank reference does not match');

    $approval = verified($payment, 'REF-DUPLICATE');
    $db->exec('CREATE TRIGGER fixture_hold_term BEFORE INSERT ON billing_subscription_terms
        FOR EACH ROW SET NEW.payment_id=NEW.payment_id+SLEEP(1)');
    $multi = curl_multi_init();
    $concurrent = [handle($first, $admin . 'decision', 1, $approval), handle($second, $admin . 'decision', 4, $approval)];
    foreach ($concurrent as $curl) curl_multi_add_handle($multi, $curl);
    do {
        $result = curl_multi_exec($multi, $running);
        check($result === CURLM_OK, 'Parallel request execution');
        if ($running && curl_multi_select($multi, 1) === -1) usleep(10000);
    } while ($running);
    $statuses = [];
    foreach ($concurrent as $curl) {
        check(curl_errno($curl) === 0, 'Both approval requests completed');
        $statuses[] = curl_getinfo($curl, CURLINFO_RESPONSE_CODE);
        curl_multi_remove_handle($multi, $curl);
    }
    curl_multi_close($multi);
    sort($statuses);
    check($statuses === [200,409], 'Concurrent approval has exactly one winner');
    check((int)$db->query("SELECT COUNT(*) FROM billing_subscription_terms WHERE payment_id=$payment")->fetchColumn() === 1,'Exactly one term');
    check((int)$db->query("SELECT COUNT(*) FROM billing_audit_events WHERE entity_id=$payment AND event_type='payment_approved'")->fetchColumn() === 1,'Exactly one audit event');
    check((int)$db->query("SELECT COUNT(*) FROM notifications WHERE event_key='billing-payment-$payment'")->fetchColumn() === 1,'Exactly one notification');
    echo "PASS self-approval, required rejection reason, verified transfer match, and concurrent approval (200/409, one term, audit event and notice).\n";

    $rollbackOrder = $quote(5);
    $rollbackId = (int)$submit(5, validUpload($rollbackOrder, 'REFROLLBACK', $png), 201, 'Rollback fixture payment')['payment_id'];
    $db->exec("CREATE TRIGGER fixture_reject_term BEFORE INSERT ON billing_subscription_terms FOR EACH ROW
        BEGIN IF NEW.payment_id=$rollbackId AND
            (SELECT reviewer_user_id FROM billing_payments WHERE id=NEW.payment_id)=1 THEN
            SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='fixture term write failure'; END IF; END");
    http(handle($first, $admin . 'decision', 1, verified($rollbackId, 'REFROLLBACK')), 503, 'Forced term insertion failure');
    check($db->query("SELECT status FROM billing_payments WHERE id=$rollbackId")->fetchColumn() === 'pending','Decision rolled back');
    check((int)$db->query('SELECT state_version FROM billing_accounts WHERE user_id=5')->fetchColumn()===0,'Account version rolled back');
    check((int)$db->query("SELECT COUNT(*) FROM billing_subscription_terms WHERE payment_id=$rollbackId")->fetchColumn()===0,'No term left by rollback');
    check((int)$db->query("SELECT COUNT(*) FROM billing_audit_events WHERE entity_id=$rollbackId AND event_type='payment_approved'")->fetchColumn()===0,'No approval audit left by rollback');
    http(handle($second, $admin . 'decision', 4, verified($rollbackId, 'REFROLLBACK')), 200, 'Retry after rollback');
    $db->exec("UPDATE billing_subscription_terms SET starts_at=UTC_TIMESTAMP()-INTERVAL 2 DAY,
        expires_at=UTC_TIMESTAMP()-INTERVAL 1 DAY WHERE payment_id=$rollbackId");
    check(jsonResponse(handle($first,$route.'subscription',5),200,'Expired term')['current']['code'] === 'free','Expired resolves to Free');

    $current = jsonResponse(handle($first,$route.'subscription',2),200,'Current')['current'];
    check($current['code'] === 'basic_pro', 'Approved term resolves to paid access');
    $renewal = $quote(2);
    $renewId = (int)$submit(2, validUpload($renewal, 'REFRENEWAL', $png), 201, 'Renewal payment')['payment_id'];
    check(jsonResponse(handle($first,$route.'subscription',2),200,'Pending renewal')['current'] === $current,'Pending renewal preserves existing term');
    $db->exec("CREATE TRIGGER fixture_reject_notice BEFORE INSERT ON notifications FOR EACH ROW
        BEGIN IF NEW.type='billing' THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='fixture notice failure'; END IF; END");
    http(handle($first, $admin . 'decision', 4, verified($renewId, 'REFRENEWAL')), 200, 'Notification failure after commit');
    $afterRenew = jsonResponse(handle($first,$route.'subscription',2),200,'Approved renewal');
    check($afterRenew['current'] === $current && $afterRenew['scheduled']['starts_at'] === $current['expires_at'], 'Renewal starts exactly at expiration');
    check($db->query("SELECT status FROM billing_payments WHERE id=$renewId")->fetchColumn() === 'approved','Notification failure did not revert approval');
    http(handle($first, $route . 'quote', 2, $quoteInput), 409, 'Conflicting future subscription refused');
    $db->exec("INSERT INTO billing_payment_proofs (payment_id, proof_version, object_key, sha256, mime_type, size_bytes,validation_status)
        VALUES ($renewId,2,'../.env',UNHEX(REPEAT('00',32)),'image/png',1,'validated')");
    http(handle($first, $route . "proof&id=$renewId", 2), 404, 'Stored traversal key refused');
    check((int)$db->query("SELECT COUNT(*) FROM billing_audit_events WHERE entity_id=$renewId AND event_type='payment_approved'")->fetchColumn() === 1,
        'Notification failure did not remove approval audit');
    check((int)$db->query("SELECT COUNT(*) FROM notifications WHERE event_key='billing-payment-$renewId'")->fetchColumn() === 0,
        'Injected notification failure took effect');
    $configure(false);
    check(jsonResponse(handle($first,$route.'subscription',2),200,'Disabled billing still reads active term')['current'] === $current,
        'Disabling billing preserves approved entitlements');
    check($legacy() === $before, 'Existing user, roles, scan, review, product and report rows preserved');
    echo "PASS transaction rollback and retry, expiration, pending renewal, non-overlap, post-commit notification failure and legacy preservation.\n";
    require __DIR__ . '/billing_entitlements_mysql.php';
    $freePlan = $db->query("SELECT id,display_name FROM billing_plans WHERE code='free'")->fetch(PDO::FETCH_ASSOC);
    http(handle($first, $admin . 'plan', 4, ['action'=>'edit','plan_id'=>(int)$freePlan['id'],
        'display_name'=>$freePlan['display_name'],'available'=>false]), 409, 'Mandatory Free plan cannot be disabled');
    http(handle($first, $admin . 'plan', 4, ['action'=>'retire','plan_id'=>(int)$freePlan['id'],
        'billing_interval'=>'monthly']), 409, 'Active Free quota version cannot be retired');
    http(handle($first, $admin . 'plan', 4, ['action'=>'publish','plan_id'=>(int)$freePlan['id'],
        'billing_interval'=>'monthly','price_minor'=>1,'scan_limit'=>1,'quota_window'=>'monthly','features'=>[]]),
        422, 'Free plan cannot be published at a nonzero price');
    check((int)$db->query("SELECT is_available FROM billing_plans WHERE code='free'")->fetchColumn() === 1
        && (int)$db->query("SELECT is_available FROM billing_plan_versions WHERE plan_id=" . (int)$freePlan['id'] . " AND billing_interval='monthly' ORDER BY version_no DESC LIMIT 1")->fetchColumn() === 1,
        'Rejected Free plan changes preserve valid quota configuration');
    $configure(true);
    $planCreate = ['action' => 'create', 'code' => 'fixture_custom', 'display_name' => 'Fixture custom', 'available' => true];
    http(handle($first, $admin . 'overview', 5), 403, 'Subscriber list is admin-only');
    http(handle($first, $admin . 'plan', 5, $planCreate), 403, 'Plan management is admin-only');
    http(handle($first, $admin . 'cancel', 5, ['account_id' => 1, 'reason' => 'Fixture']), 403, 'Admin subscriber management is admin-only');
    $newPlan = jsonResponse(handle($first, $admin . 'plan', 4, $planCreate), 200, 'Create catalog identity')['plan_id'];
    http(handle($first, $admin . 'plan', 4, $planCreate), 409, 'Duplicate catalog code rejected');
    $publish = ['action' => 'publish', 'plan_id' => $newPlan, 'billing_interval' => 'monthly',
        'price_minor' => 2400, 'scan_limit' => 6, 'quota_window' => 'term', 'features' => ['file_import']];
    http(handle($first, $admin . 'plan', 4, array_replace($publish, ['price_minor' => 5001])), 422, 'Price above allowed PHP range');
    http(handle($first, $admin . 'plan', 4, array_replace($publish, ['price_minor' => 1999])), 422, 'Price below allowed PHP range');
    http(handle($first, $admin . 'plan', 4, array_replace($publish, ['features' => ['unapproved_fixture_feature']])),
        422, 'Unapproved feature policy rejected');
    http(handle($first, $admin . 'plan', 4, $publish), 200, 'Publish explicit paid policy');
    $yearlyPublish = array_replace($publish, ['billing_interval' => 'yearly', 'price_minor' => 24000]);
    http(handle($first, $admin . 'plan', 4, $yearlyPublish), 422, 'Direct yearly plan publication is rejected');
    $db->exec("INSERT INTO billing_plan_versions
        (plan_id,version_no,billing_interval,price_minor,currency,scan_limit,quota_window,entitlements_json,is_available)
        VALUES ($newPlan,1,'yearly',24000,'PHP',6,'term','{}',1)");
    $historicalYearlyId = (int)$db->lastInsertId();
    $planRows = jsonResponse(handle($first, $route . 'plans', 5), 200, 'Updated catalog')['plans'];
    $publishedId = array_values(array_filter($planRows, static fn(array $row): bool => $row['code'] === 'fixture_custom'
        && $row['billing_interval'] === 'monthly'))[0]['plan_version_id'];
    check(count(array_filter($planRows, static fn(array $row): bool => $row['code'] === 'fixture_custom'
        && $row['billing_interval'] === 'yearly')) === 0, 'Historical yearly version is not offered in the customer catalog');
    http(handle($first, $route . 'quote', 5, ['plan_version_id' => $historicalYearlyId, 'payment_method_id' => 1]),
        422, 'Direct quote for a historical yearly version is rejected');
    check((int)$db->query("SELECT COUNT(*) FROM billing_plan_versions WHERE id=$historicalYearlyId AND billing_interval='yearly'")->fetchColumn() === 1,
        'Historical yearly version remains stored');
    $historyOverview = jsonResponse(handle($first, $admin . 'overview', 4), 200, 'Admin historical catalog view');
    check(count(array_filter($historyOverview['versions'], static fn(array $row): bool =>
        (string)$row['plan_version_id'] === (string)$historicalYearlyId && $row['billing_interval'] === 'yearly')) === 1,
        'Admin catalog history can still read the legacy yearly version');
    $db->exec("INSERT INTO billing_payment_methods (id,rail,reference_namespace,version_no,display_name,instructions,is_available)
        VALUES (2,'bank_transfer','fixture-bank',1,'Fixture bank','Synthetic fixture bank instructions',1)");
    $db->exec('INSERT INTO billing_accounts (user_id) VALUES (9)');
    $legacyAccount = (int)$db->lastInsertId();
    $legacyVersion = $db->prepare("INSERT INTO billing_change_requests
        (account_id,requested_plan_version_id,request_type,expected_account_version)
        VALUES (?,?,'subscribe',0)");
    $legacyVersion->execute([$legacyAccount, $historicalYearlyId]);
    $legacyChange = (int)$db->lastInsertId();
    $legacyIntent = $db->prepare("INSERT INTO billing_payment_intents
        (account_id,change_request_id,plan_version_id,payment_method_id,amount_minor,currency,expires_at)
        VALUES (?,?,?,2,24000,'PHP',DATE_ADD(UTC_TIMESTAMP(6),INTERVAL 30 MINUTE))");
    $legacyIntent->execute([$legacyAccount, $legacyChange, $historicalYearlyId]);
    $legacyIntentId = (int)$db->lastInsertId();
    http(handle($first, $route . 'submit', 9, ['intent_id'=>$legacyIntentId,'payment_method_id'=>2,
        'amount_minor'=>'24000','currency'=>'PHP','reference'=>'LEGACY-YEARLY-SUBMIT']),
        422, 'Direct submission for a historical yearly intent is rejected');
    $legacyMethod = $db->query('SELECT rail,reference_namespace FROM billing_payment_methods WHERE id=2')->fetch(PDO::FETCH_ASSOC);
    $legacyPaymentStmt = $db->prepare("INSERT INTO billing_payments
        (account_id,intent_id,payment_method_id,rail,reference_namespace,reference_normalized)
        VALUES (?,?,2,?,?,?)");
    $legacyPaymentStmt->execute([$legacyAccount, $legacyIntentId, $legacyMethod['rail'],
        $legacyMethod['reference_namespace'], 'LEGACY-YEARLY-APPROVAL']);
    $legacyPaymentId = (int)$db->lastInsertId();
    http(handle($first, $admin . 'decision', 4, ['payment_id'=>$legacyPaymentId,'decision'=>'approve',
        'verified'=>true,'verified_reference'=>'LEGACY-YEARLY-APPROVAL','verified_amount_minor'=>'24000',
        'verified_currency'=>'PHP','verified_payment_method_id'=>2]),
        422, 'Direct approval of a yearly intent is rejected');
    check($db->query("SELECT status FROM billing_payments WHERE id=$legacyPaymentId")->fetchColumn() === 'pending'
        && (int)$db->query("SELECT COUNT(*) FROM billing_subscription_terms WHERE payment_id=$legacyPaymentId")->fetchColumn() === 0,
        'Rejected yearly approval creates no entitlement or term');
    $historicChange = $db->prepare("INSERT INTO billing_change_requests
        (account_id,requested_plan_version_id,request_type,expected_account_version)
        VALUES (?,?,'subscribe',0)");
    $historicChange->execute([$legacyAccount, $historicalYearlyId]);
    $historicChangeId = (int)$db->lastInsertId();
    $historicIntent = $db->prepare("INSERT INTO billing_payment_intents
        (account_id,change_request_id,plan_version_id,payment_method_id,amount_minor,currency,expires_at)
        VALUES (?,?,?,2,24000,'PHP',DATE_ADD(UTC_TIMESTAMP(6),INTERVAL 30 MINUTE))");
    $historicIntent->execute([$legacyAccount, $historicChangeId, $historicalYearlyId]);
    $historicIntentId = (int)$db->lastInsertId();
    $historicPaymentStmt = $db->prepare("INSERT INTO billing_payments
        (account_id,intent_id,payment_method_id,rail,reference_namespace,reference_normalized,status,reviewer_user_id,decided_at,decision_reason)
        VALUES (?,?,2,?,?,?,'approved',4,UTC_TIMESTAMP(6),'Historical fixture approval')");
    $historicPaymentStmt->execute([$legacyAccount, $historicIntentId, $legacyMethod['rail'],
        $legacyMethod['reference_namespace'], 'LEGACY-YEARLY-APPROVED']);
    $historicPaymentId = (int)$db->lastInsertId();
    $historicTerm = $db->prepare("INSERT INTO billing_subscription_terms (account_id,payment_id,starts_at,expires_at)
        VALUES (?, ?, TIMESTAMPADD(DAY,-1,UTC_TIMESTAMP(6)), TIMESTAMPADD(MONTH,11,UTC_TIMESTAMP(6)))");
    $historicTerm->execute([$legacyAccount, $historicPaymentId]);
    $legacySubscription = jsonResponse(handle($first, $route . 'subscription', 9), 200, 'Read historical yearly subscription');
    check($legacySubscription['current']['billing_interval'] === 'yearly'
        && (string)$legacySubscription['current']['price_minor'] === '24000',
        'Previously approved yearly term remains effective without conversion');
    $customQuote = jsonResponse(handle($first, $route . 'quote', 5, [
        'plan_version_id' => $publishedId, 'payment_method_id' => 2]), 201, 'Select published plan using bank transfer');
    check($customQuote['amount_minor'] === '2400' && $customQuote['payment_method']['rail'] === 'bank_transfer',
        'New catalog quote uses the server amount and selected bank transfer method');
    $customPayment = (int)$submit(5, array_replace(validUpload($customQuote, 'FIXTURE-LIFECYCLE', $png),
        ['payment_method_id' => '2']), 201, 'New paid term bank transfer submission')['payment_id'];
    check(jsonResponse(handle($first, $route . 'subscription', 5), 200, 'Pending access')['current']['code'] === 'free',
        'Pending proof does not activate custom plan');
    $customVerify = array_replace(verified($customPayment,'FIXTURE-LIFECYCLE'),
        ['verified_amount_minor' => '2400', 'verified_payment_method_id' => 2]);
    http(handle($first, $admin . 'decision', 4, $customVerify), 200, 'Activate custom plan by admin approval');
    http(handle($first, $admin . 'plan', 4, array_replace($publish, ['price_minor' => 2500])), 200, 'Publish edited plan terms as a revision');
    $subscription = jsonResponse(handle($first, $route . 'subscription', 5), 200, 'Current purchased plan');
    check($subscription['current']['code'] === 'fixture_custom'
        && (string)$subscription['current']['price_minor'] === '2400' && $subscription['quota']['limit'] === 6,
        'Plan revision preserves the purchased price and quota');
    check($subscription['can_cancel'] === true && count($subscription['change_history']) > 0, 'User sees cancellation eligibility and history');
    http(handle($first, $route . 'cancel', 2, []), 409, 'Free account cannot schedule cancellation');
    $beforeCancel = $legacy();
    $cancel = jsonResponse(handle($first, $route . 'cancel', 5, ['user_id' => 2]), 200, 'Owner schedules term-end cancellation');
    check($cancel['effective_at'] === $subscription['current']['expires_at'], 'Cancellation preserves prepaid access');
    $retained = jsonResponse(handle($first, $route . 'subscription', 5), 200, 'Subscription after cancellation');
    check($retained['current']['code'] === 'fixture_custom' && $retained['can_cancel'] === false,
        'A scheduled cancellation retains access and cannot be repeated');
    http(handle($first, $route . 'cancel', 5, []), 409, 'Duplicate cancellation rejected');
    $db->exec("UPDATE billing_subscription_terms SET starts_at=UTC_TIMESTAMP(6)-INTERVAL 2 DAY,
        expires_at=UTC_TIMESTAMP(6)-INTERVAL 1 DAY WHERE payment_id=$customPayment");
    check(jsonResponse(handle($first, $route . 'subscription', 5), 200, 'Expired cancelled term')['current']['code'] === 'free',
        'Cancelled term resolves to Free after paid access expires');
    $overview = jsonResponse(handle($first, $admin . 'overview', 4), 200, 'Subscriber, catalog and revenue overview');
    $paidAmount = (string)$db->query("SELECT SUM(i.amount_minor) FROM billing_payments b
        JOIN billing_payment_intents i ON i.id=b.intent_id WHERE b.status='approved'")->fetchColumn();
    check(count($overview['subscribers']) > 0 && count($overview['plans']) >= 4
        && (string)$overview['revenue'][0]['total_minor'] === $paidAmount, 'Revenue counts approved fixture transactions only');
    $approvedRows = jsonResponse(handle($first, $admin . 'payments&status=approved', 4), 200, 'Admin payment history')['payments'];
    check($approvedRows && array_unique(array_column($approvedRows, 'status')) === ['approved']
        && (int)$approvedRows[0]['reviewer_user_id'] === 4, 'Admin payment history includes reviewer and status');
    http(handle($first, $admin . 'plan', 4, ['action'=>'retire','plan_id'=>$newPlan,'billing_interval'=>'monthly']),
        200, 'Retire catalog period');
    check($legacy() === $beforeCancel, 'New administration and cancellation preserve existing customers, scans and reports');
    $configure(false);
    http(handle($first, $admin . 'plan', 4, $publish), 200, 'Admin can prepare an approved catalog while customer billing is disabled');
    http(handle($first, $route . 'quote', 1, ['plan_version_id'=>$publishedId,'payment_method_id'=>1]),
        503, 'Customer quotes stay disabled while catalog administration is available');
    $disabledOverview = jsonResponse(handle($first, $admin . 'overview', 4), 200, 'Disabled billing catalog overview');
    check($disabledOverview['enabled'] === false && $disabledOverview['catalog_management_enabled'] === true,
        'Management capability is distinct from customer billing activation');
    echo "PASS catalog validation/versioning, admin authorization, cancellation, payment and term history, and recorded revenue.\n";

    if ($testUi) {
        $addFixtureUser = $db->prepare('INSERT INTO users (id,username,email,password_hash) VALUES (?,?,?,?)');
        foreach ([6,7,8] as $id) {
            $addFixtureUser->execute([$id,"fixture$id","fixture$id@example.test",password_hash(bin2hex(random_bytes(20)), PASSWORD_DEFAULT)]);
        }
        $browserProofs = [fixturePngVariant($png), fixturePngVariant($png), fixturePngVariant($png)];
        http(handle($first, 'admin/billing/payments', 4), 200, 'Admin queue is readable while billing is disabled');
        http(handle($first, 'admin/billing/decision', 4,
            ['payment_id' => $payment, 'decision' => 'reject', 'reason' => 'Disabled fixture probe']),
            503, 'Admin decisions are disabled while billing is off');
        $configure(true);
        $browserConfig = [
            'origin' => "http://127.0.0.1:$first", 'png' => fixturePngVariant($png), 'proofs' => $browserProofs,
            'owner' => JWT::generate(['id' => 6]), 'other' => JWT::generate(['id' => 7]),
            'review_owner' => JWT::generate(['id' => 8]),
            'admin' => JWT::generate(['id' => 4]),
        ];
        $browser = proc_open(['node', '--test', __DIR__ . '/billing_ui_browser.cjs'],
            [0=>['pipe','r'], 1=>STDOUT, 2=>STDERR], $pipes, $root,
            array_merge(getenv(), ['BILLING_BROWSER_FIXTURE' => json_encode($browserConfig, JSON_THROW_ON_ERROR)]));
        check(is_resource($browser), 'Start disposable browser test');
        fclose($pipes[0]);
        check(proc_close($browser) === 0, 'Browser billing test with disposable PHP and MySQL');
        check((int)$db->query("SELECT COUNT(*) FROM billing_payments p JOIN billing_accounts a ON a.id=p.account_id
            WHERE a.user_id=6 AND p.reference_normalized='FIXTURE-UI-REFERENCE' AND p.status='approved'")->fetchColumn() === 1,
            'Browser double-click produced one manually approved payment');
        $decisions = $db->query("SELECT p.reference_normalized, p.status, COUNT(e.id) AS audits
            FROM billing_payments p
            LEFT JOIN billing_audit_events e ON e.entity_id=CAST(p.id AS CHAR)
                AND e.event_type=CONCAT('payment_',p.status)
            WHERE p.reference_normalized IN ('FIXTURE-ADMIN-APPROVE','FIXTURE-ADMIN-REJECT','FIXTURE-ADMIN-OWN')
            GROUP BY p.reference_normalized,p.status ORDER BY p.reference_normalized")->fetchAll(PDO::FETCH_ASSOC);
        check(array_column($decisions, 'status') === ['approved','pending','rejected']
            && array_map('intval', array_column($decisions, 'audits')) === [1,0,1],
            'Admin browser decisions write exactly one audit event each and self-approval leaves the payment pending');
        echo "PASS admin billing decision audit events and self-approval preservation.\n";
    }
    require_once $root . '/backend/controllers/AdminController.php';
    $adminDelete = (new AdminController($db))->deleteUser(4, ['id'=>1,'role'=>'admin']);
    check(($adminDelete['success'] ?? true) === false && ($adminDelete['status'] ?? null) === 409
        && (int)$db->query('SELECT COUNT(*) FROM users WHERE id=4 AND role=\'admin\'')->fetchColumn() === 1,
        'Administrator referenced by billing reviewer/audit history cannot be deleted');
    echo "PASS billing attribution blocks admin deletion without removing the account.\n";
    $db->exec('ALTER TABLE billing_payment_proofs DROP INDEX uq_bill_proof_sha256');
    $existingProof = $db->query("SELECT sha256,mime_type,size_bytes FROM billing_payment_proofs
        WHERE payment_id=$payment AND proof_version=1")->fetch(PDO::FETCH_ASSOC);
    check(is_array($existingProof), 'Existing proof available for duplicate migration preflight fixture');
    $insertDuplicateProof = $db->prepare("INSERT INTO billing_payment_proofs
        (payment_id,proof_version,object_key,sha256,mime_type,size_bytes,validation_status)
        VALUES (?,2,?,?,?,?,'validated')");
    $duplicateObjectKey = bin2hex(random_bytes(32));
    $insertDuplicateProof->execute([$selfId,$duplicateObjectKey,$existingProof['sha256'],
        $existingProof['mime_type'],$existingProof['size_bytes']]);
    $quotedHash = $db->quote($existingProof['sha256']);
    $duplicateRowsBefore = $db->query("SELECT id,payment_id,proof_version,HEX(sha256) AS digest,HEX(object_key) AS object_key
        FROM billing_payment_proofs WHERE sha256=$quotedHash ORDER BY id")->fetchAll(PDO::FETCH_ASSOC);
    $proofFilesBeforeMigration = array_map('basename', glob($privateDir . '/*') ?: []);
    sort($proofFilesBeforeMigration);
    $migrationStopped = false;
    try {
        Database::applyBillingMigrations($db);
    } catch (RuntimeException $error) {
        $migrationStopped = str_contains($error->getMessage(), 'duplicate payment-proof SHA-256');
    }
    $duplicateRowsAfter = $db->query("SELECT id,payment_id,proof_version,HEX(sha256) AS digest,HEX(object_key) AS object_key
        FROM billing_payment_proofs WHERE sha256=$quotedHash ORDER BY id")->fetchAll(PDO::FETCH_ASSOC);
    $proofFilesAfterMigration = array_map('basename', glob($privateDir . '/*') ?: []);
    sort($proofFilesAfterMigration);
    check($migrationStopped && $duplicateRowsAfter === $duplicateRowsBefore
        && $proofFilesAfterMigration === $proofFilesBeforeMigration
        && (int)$db->query("SELECT COUNT(*) FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=DATABASE()
            AND TABLE_NAME='billing_payment_proofs' AND INDEX_NAME='uq_bill_proof_sha256'")->fetchColumn() === 0,
        'Duplicate-hash preflight stops before index DDL and preserves all rows and proof files');
    echo "PASS migration duplicate preflight preserves proof rows and files without applying DDL.\n";
    echo 'Fixture checks passed: ' . $GLOBALS['billing_assertion_count'] . PHP_EOL;
} finally {
    foreach ($servers as $process) {
        proc_terminate($process);
        proc_close($process);
    }
}
