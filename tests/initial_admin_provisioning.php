<?php
declare(strict_types=1);

// This fixture expects a freshly initialized and isolated MySQL server.
$port = (int)getenv('ECHOTRACE_FIXTURE_MYSQL_PORT');
$dataDir = realpath((string)getenv('ECHOTRACE_FIXTURE_MYSQL_DIR'));
$fixtureRoot = realpath(__DIR__ . '/../.rc8-install-fixture');
if ($port < 20000 || $dataDir === false || $fixtureRoot === false
    || !str_starts_with($dataDir, $fixtureRoot . DIRECTORY_SEPARATOR)) {
    throw new RuntimeException('A dedicated disposable MySQL fixture is required.');
}

function expect(bool $condition, string $label): void
{
    if (!$condition) throw new RuntimeException($label);
}

$connection = new PDO("mysql:host=127.0.0.1;port={$port};charset=utf8mb4", 'root', '',
    [PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION]);
expect(realpath((string)$connection->query('SELECT @@datadir')->fetchColumn()) === $dataDir, 'Fixture instance identity');
$mode = $argv[1] ?? '';
if ($mode === 'worker') {
    require __DIR__ . '/../backend/services/InitialAdminProvisioning.php';
    $worker = $argv[2] ?? '';
    expect(in_array($worker, ['one', 'two'], true), 'Valid fixture worker');
    $connection->exec('USE echotrace_fixture_concurrent');
    $barrier = $dataDir . '/concurrent-';
    file_put_contents($barrier . $worker, 'ready');
    $deadline = microtime(true) + 10;
    while (!is_file($barrier . 'start')) {
        expect(microtime(true) < $deadline, 'Worker barrier timeout');
        usleep(10000);
    }
    try {
        $won = InitialAdminProvisioning::provision(
            $connection, 'owner_' . $worker, $worker . '@example.test', bin2hex(random_bytes(24))
        );
    } catch (PDOException $error) {
        // InnoDB may abort one contender over the same unique marker.
        if (!in_array((int)($error->errorInfo[1] ?? 0), [1062, 1213], true)) throw $error;
        $won = false;
    }
    echo $won ? 'won' : 'refused';
    exit;
}

if ($mode === 'registration') {
    $httpPort = (int)getenv('ECHOTRACE_FIXTURE_HTTP_PORT');
    expect($httpPort >= 20000 && $httpPort !== $port, 'Isolated HTTP port');
    $connection->exec('USE echotrace_fixture_registration');
    foreach ([
        ['role' => 'admin'],
        ['role' => 'admin', 'is_admin' => true, 'admin' => true, 'permissions' => ['admin'],
            'status' => 'blocked', 'email_verified_at' => '2026-01-01', 'google_id' => 'submitted'],
    ] as $index => $fields) {
        $payload = ['username' => 'registration_' . $index, 'email' => "fixture$index@example.test",
            'password' => bin2hex(random_bytes(24))] + $fields;
        $context = stream_context_create(['http' => [
            'method' => 'POST', 'header' => "Content-Type: application/json\r\n",
            'content' => json_encode($payload, JSON_THROW_ON_ERROR), 'timeout' => 10,
            'ignore_errors' => true, 'follow_location' => 0,
        ]]);
        $response = file_get_contents(
            "http://127.0.0.1:$httpPort/backend/api/index.php?route=auth/register", false, $context
        );
        $result = json_decode($response, true, 512, JSON_THROW_ON_ERROR);
        expect(str_contains($http_response_header[0], ' 200 ') && ($result['status'] ?? null) === 503,
            'Expected API JSON status for fixture mail-disabled registration, got ' .
            $http_response_header[0] . ' / ' . ($result['error'] ?? '(no error field)'));
        expect(($result['requires_verification'] ?? false) === true, 'Registration reached verification');
    }
    $rows = $connection->query('SELECT role, status, google_id, email_verified_at FROM users')->fetchAll(PDO::FETCH_ASSOC);
    expect(count($rows) === 2, 'Both HTTP registrations persisted');
    foreach ($rows as $row) {
        expect($row === ['role' => 'user', 'status' => 'active', 'google_id' => null, 'email_verified_at' => null],
            'Public registration ignores role and privilege fields');
    }
    echo "Two actual HTTP requests created ordinary, unverified users only.\n";
    exit;
}

$connection->exec('CREATE DATABASE echotrace_fixture_fresh');
$connection->exec('CREATE DATABASE echotrace_fixture_import');

// Supply only disposable fixture connection settings, without loading a local .env.
$fixtureDatabase = 'echotrace_fixture_fresh';
function echotrace_env(string $key, mixed $default = null): mixed
{
    return match ($key) {
        'ECHOTRACE_DB_HOST' => '127.0.0.1;port=' . $GLOBALS['port'],
        'ECHOTRACE_DB_NAME' => $GLOBALS['fixtureDatabase'],
        'ECHOTRACE_DB_USER' => 'root',
        'ECHOTRACE_DB_PASSWORD' => '',
        default => $default,
    };
}
require __DIR__ . '/../backend/config/database.php';
require __DIR__ . '/../backend/services/InitialAdminProvisioning.php';
require __DIR__ . '/../backend/models/User.php';

$password = bin2hex(random_bytes(24));
$defaults = ['ai_detection_threshold', 'duplicate_similarity_threshold', 'max_reviews_per_scan', 'system_name'];
$fresh = (new Database())->getConnection();
expect((int)$fresh->query('SELECT COUNT(*) FROM users')->fetchColumn() === 0, 'PHP fresh install leaves users empty');
expect($fresh->query('SELECT setting_key FROM settings ORDER BY setting_key')->fetchAll(PDO::FETCH_COLUMN) === $defaults, 'PHP fresh settings');
try {
    InitialAdminProvisioning::provision($fresh, 'owner', 'owner@example.test', '');
    throw new RuntimeException('Missing credential must be rejected');
} catch (InvalidArgumentException) {}
expect((int)$fresh->query('SELECT COUNT(*) FROM initial_admin_provisioning')->fetchColumn() === 0, 'Rejected credential does not claim setup');
expect(InitialAdminProvisioning::provision($fresh, 'owner', 'owner@example.test', $password), 'First-admin provisioning');
$admin = $fresh->query('SELECT * FROM users')->fetch();
expect($admin['role'] === 'admin' && $admin['email_verified_at'] !== null
    && password_verify($password, $admin['password_hash']), 'Initial administrator can authenticate');
expect(!InitialAdminProvisioning::provision($fresh, 'another', 'another@example.test', $password), 'Second setup refused');
expect($fresh->query('SELECT * FROM users')->fetch() === $admin, 'Repeated setup preserves password and role');
expect((new User($fresh))->create('member', 'member@example.test', $password) !== false, 'Standard model creates user');
expect($fresh->query("SELECT role FROM users WHERE username = 'member'")->fetchColumn() === 'user', 'Standard account stays user');

$fixtureDatabase = 'echotrace_fixture_import';
$import = (new Database())->getConnection(false);
$import->exec(file_get_contents(__DIR__ . '/../database/echotrace.sql'));
expect((int)$import->query('SELECT COUNT(*) FROM users')->fetchColumn() === 0, 'SQL import leaves users empty');
expect($import->query('SELECT setting_key FROM settings ORDER BY setting_key')->fetchAll(PDO::FETCH_COLUMN) === $defaults, 'SQL import settings');
expect((new User($import))->create('existing_admin', 'existing@example.test', $password, 'admin') !== false, 'Existing admin fixture');
expect((new User($import))->create('existing_user', 'existing-user@example.test', $password) !== false, 'Existing user fixture');
$before = $import->query('SELECT * FROM users ORDER BY id')->fetchAll();
$reopened = (new Database())->getConnection(false);
expect(!InitialAdminProvisioning::provision($reopened, 'another', 'another@example.test', $password), 'Existing installation refused');
expect($reopened->query('SELECT * FROM users ORDER BY id')->fetchAll() === $before, 'Existing credentials and roles preserved');
expect(password_verify($password, $before[0]['password_hash']), 'Existing administrator password still works');
$connection->exec('CREATE DATABASE echotrace_fixture_completed');
$fixtureDatabase = 'echotrace_fixture_completed';
$completed = (new Database())->getConnection(false);
$completed->exec(file_get_contents(__DIR__ . '/../database/echotrace.sql'));
$completed->exec('INSERT INTO initial_admin_provisioning (id) VALUES (1)');
expect(!InitialAdminProvisioning::provision($completed, 'owner', 'owner@example.test', $password), 'Completion marker prevents reuse even with no accounts');
$connection->exec('CREATE DATABASE echotrace_fixture_cli');
$fixtureDatabase = 'echotrace_fixture_cli';
(new Database())->getConnection(false)->exec(file_get_contents(__DIR__ . '/../database/echotrace.sql'));
foreach (['rollback', 'concurrent', 'registration'] as $scenario) {
    $fixtureDatabase = 'echotrace_fixture_' . $scenario;
    $connection->exec('CREATE DATABASE ' . $fixtureDatabase);
    (new Database())->getConnection(false)->exec(file_get_contents(__DIR__ . '/../database/echotrace.sql'));
}

// Exercise the supported registration schema on the disposable HTTP database.
$fixtureDatabase = 'echotrace_fixture_registration';
$registration = (new Database())->getConnection();
$registration->exec(file_get_contents(__DIR__ . '/../database/migrations/20261124_add_otp_purpose.sql'));

$fixtureDatabase = 'echotrace_fixture_rollback';
$rollback = (new Database())->getConnection(false);
$rollback->exec("CREATE TRIGGER fixture_reject_admin BEFORE INSERT ON users FOR EACH ROW
    BEGIN
        IF NEW.username = 'reject_me' THEN
            IF EXISTS (SELECT 1 FROM initial_admin_provisioning) THEN
                SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'fixture rejection after claim';
            END IF;
            SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'fixture marker missing';
        END IF;
    END");
try {
    InitialAdminProvisioning::provision($rollback, 'reject_me', 'reject@example.test', $password);
    throw new RuntimeException('Expected account insert failure');
} catch (PDOException $error) {
    expect(str_contains($error->getMessage(), 'fixture rejection after claim'), 'Insert failed after marker was visible');
}
expect((int)$rollback->query('SELECT COUNT(*) FROM initial_admin_provisioning')->fetchColumn() === 0, 'Failed insertion rolls back marker');
expect((int)$rollback->query('SELECT COUNT(*) FROM users')->fetchColumn() === 0, 'Failed insertion leaves users empty');
expect(InitialAdminProvisioning::provision($rollback, 'retry_owner', 'retry@example.test', $password), 'Valid retry succeeds');
echo "Forced account insert failure rolled back the marker, and valid retry succeeded.\n";

$fixtureDatabase = 'echotrace_fixture_concurrent';
$concurrent = (new Database())->getConnection(false);
$concurrent->exec('CREATE TRIGGER fixture_hold_claim BEFORE INSERT ON initial_admin_provisioning
    FOR EACH ROW SET NEW.id = NEW.id + SLEEP(1)');
$workers = [];
try {
    foreach (['one', 'two'] as $worker) {
        $process = proc_open([PHP_BINARY, __FILE__, 'worker', $worker], [
            0 => ['pipe', 'r'], 1 => ['pipe', 'w'], 2 => ['pipe', 'w'],
        ], $pipes);
        expect(is_resource($process), 'Start independent fixture worker');
        fclose($pipes[0]);
        $workers[] = [$process, $pipes];
    }
    $deadline = microtime(true) + 10;
    while (!is_file($dataDir . '/concurrent-one') || !is_file($dataDir . '/concurrent-two')) {
        expect(microtime(true) < $deadline, 'Both worker connections reached the start barrier');
        usleep(10000);
    }
    file_put_contents($dataDir . '/concurrent-start', 'start');
    $results = [];
    foreach ($workers as [$process, $pipes]) {
        stream_set_timeout($pipes[1], 15);
        $results[] = trim(stream_get_contents($pipes[1]));
        $timedOut = stream_get_meta_data($pipes[1])['timed_out'];
        expect(!$timedOut, 'Concurrent worker completed within timeout');
        $stderr = stream_get_contents($pipes[2]);
        fclose($pipes[1]);
        fclose($pipes[2]);
        expect(proc_close($process) === 0 && $stderr === '', 'Concurrent worker exited cleanly');
    }
    sort($results);
    expect($results === ['refused', 'won'], 'Exactly one provisioning attempt succeeds');
    expect((int)$concurrent->query("SELECT COUNT(*) FROM users WHERE role = 'admin'")->fetchColumn() === 1,
        'Exactly one administrator persists');
    expect((int)$concurrent->query('SELECT COUNT(*) FROM initial_admin_provisioning')->fetchColumn() === 1,
        'Exactly one completion marker persists');
    echo "Two independent concurrent connections yielded one winner, one administrator, and one completion marker.\n";
} finally {
    foreach ($workers as [$process, $pipes]) {
        if (is_resource($process)) {
            proc_terminate($process);
            foreach ($pipes as $pipe) if (is_resource($pipe)) fclose($pipe);
            proc_close($process);
        }
    }
}
echo "Fresh PHP schema, SQL import, provisioning, repeat prevention, and account preservation passed.\n";
