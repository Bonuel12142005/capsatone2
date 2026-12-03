<?php
declare(strict_types=1);

require __DIR__ . '/../backend/config/env.php';
require __DIR__ . '/../backend/services/GoogleExtensionWebOAuthService.php';
require __DIR__ . '/../backend/models/ScanHistory.php';

function check(bool $condition, string $description): void {
    if (!$condition) throw new RuntimeException($description);
}

$db = new PDO('sqlite::memory:', null, null, [PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION]);
$db->exec('CREATE TABLE google_extension_oauth_transactions (
    id INTEGER PRIMARY KEY, flow_id TEXT UNIQUE, extension_id TEXT, state_hash TEXT, nonce TEXT,
    pkce_verifier_ciphertext TEXT, browser_binding_hash TEXT, proof_hash TEXT, status TEXT,
    expires_at TEXT, created_at TEXT
)');
putenv('GOOGLE_EXTENSION_WEB_FLOW_ENABLED=0');
$service = new GoogleExtensionWebOAuthService($db);
check($service->start([], [])['error_code'] === 'google_extension_unavailable', 'Disabled flow');
putenv('GOOGLE_EXTENSION_WEB_FLOW_ENABLED=1');
putenv('GOOGLE_CLIENT_ID=1234-fixture.apps.googleusercontent.com');
putenv('GOOGLE_CLIENT_SECRET=local-test-fixture');
putenv('ECHOTRACE_GOOGLE_OAUTH_ENCRYPTION_KEY=' . base64_encode(random_bytes(32)));
putenv('ECHOTRACE_GOOGLE_EXTENSION_OAUTH_ORIGIN=https://echotrace.site');
$origin = ['HTTP_ORIGIN' => 'https://echotrace.website'];
check($service->start([], $origin)['error_code'] === 'google_extension_origin_mismatch', 'Reject origin mismatch');
putenv('ECHOTRACE_GOOGLE_EXTENSION_OAUTH_ORIGIN=https://echotrace.website');
$binding = null;
GoogleExtensionWebOAuthService::setCookieWriterForTests(static function ($name, $value, $options) use (&$binding) {
    check($options['secure'] && $options['httponly'] && $options['samesite'] === 'None', 'Secure form_post binding');
    $binding = $value;
});
$data = ['flow_id' => str_repeat('A', 43), 'proof_hash' => str_repeat('B', 43), 'extension_id' => str_repeat('c', 32)];
$start = $service->start($data, $origin);
check($start['success'] ?? false, 'Valid start');
parse_str(parse_url($start['authorization_url'], PHP_URL_QUERY), $params);
check($params['redirect_uri'] === 'https://echotrace.website/backend/api/index.php?route=auth/google-extension-callback', 'Exact callback URI');
check($params['response_mode'] === 'form_post' && $params['code_challenge_method'] === 'S256', 'Authorization flow');
check(strlen($params['code_challenge']) === 43, 'PKCE challenge length');
$row = $db->query('SELECT * FROM google_extension_oauth_transactions')->fetch(PDO::FETCH_ASSOC);
check($row['state_hash'] === hash('sha256', $params['state']), 'State stored as hash');
check($row['browser_binding_hash'] === hash('sha256', $binding), 'Cookie binding stored as hash');
check($row['extension_id'] === $data['extension_id'], 'Extension ID bound to transaction');
check(($service->callback(['state' => $params['state']], [])['status'] ?? 0) === 400, 'Callback requires browser binding');

$db->exec("CREATE TABLE products (id INTEGER PRIMARY KEY, title TEXT, platform TEXT, image_url TEXT, url TEXT, external_id TEXT, rating REAL);
    CREATE TABLE scan_history (id INTEGER PRIMARY KEY, user_id INTEGER, product_id INTEGER, trust_score REAL,
        fake_count INTEGER, genuine_count INTEGER, uncertain_count INTEGER, risk_level TEXT, scan_date TEXT,
        review_source TEXT, duration_ms INTEGER, scan_metadata TEXT, review_ids_json TEXT);
    CREATE TABLE reports (scan_history_id INTEGER, product_id INTEGER);
    INSERT INTO products (id, title, platform) VALUES (1, 'Local fixture', 'shopee');
    INSERT INTO scan_history (id, user_id, product_id, trust_score, fake_count, genuine_count, uncertain_count, scan_date)
       VALUES (1, 10, 1, 75, 1, 2, 1, '2026-11-01'), (2, 20, 1, 100, 0, 4, 0, '2026-11-01'),
              (3, 10, 1, 85, 0, 1, 0, '2026-11-02');
    INSERT INTO reports VALUES (1, 1), (2, 1), (2, 1);");
$history = new ScanHistory($db);
$first = $history->getUserHistory(10);
$second = $history->getUserHistory(20);
check(array_column($first, 'id') === [3, 1] && array_column($second, 'id') === [2], 'History owner scope and ordering');
check($first[0]['scan_status'] === null && $first[1]['scan_status'] === 'completed', 'Status for existing and missing reports');
check($history->getReportByScanId(2, 10) === false && $history->getReportByScanId(1, 10) !== false, 'Report owner scope');
check($history->getUserHistory(30) === [], 'Empty history');
$path = tempnam(sys_get_temp_dir(), 'echotrace-history-');
check($path !== false, 'Create local persistence fixture');
try {
    $disk = new PDO('sqlite:' . $path);
    $disk->exec("CREATE TABLE products (id INTEGER PRIMARY KEY, title TEXT, platform TEXT, image_url TEXT, url TEXT);
        CREATE TABLE scan_history (id INTEGER PRIMARY KEY, user_id INTEGER, product_id INTEGER, trust_score REAL,
            fake_count INTEGER, genuine_count INTEGER, uncertain_count INTEGER, risk_level TEXT,
            request_id TEXT, duration_ms INTEGER, review_source TEXT, scan_metadata TEXT, scan_date TEXT DEFAULT CURRENT_TIMESTAMP);
        CREATE TABLE reports (scan_history_id INTEGER);
        INSERT INTO products (id, title, platform) VALUES (1, 'Persistent fixture', 'shopee');");
    $scanId = (new ScanHistory($disk))->createScan(10, 1, 75, 1, 2, 1);
    check($scanId !== false, 'Write scan through model');
    $disk = null;

    $disk = new PDO('sqlite:' . $path);
    $reopened = new ScanHistory($disk);
    check(array_column($reopened->getUserHistory(10), 'id') === [(int)$scanId], 'Scan survives reopening the database');
    check($reopened->getUserHistory(20) === [], 'Second user cannot see the persisted scan');
} finally {
    unset($reopened, $disk);
    unlink($path);
}
echo "RC v8 OAuth start, callback binding, and scan/report ownership passed.\n";
