<?php
declare(strict_types=1);

require_once __DIR__ . '/../backend/models/Product.php';
require_once __DIR__ . '/../backend/models/Review.php';
require_once __DIR__ . '/../backend/models/ScanHistory.php';
require_once __DIR__ . '/../backend/controllers/ScanController.php';

function assertSameValue(mixed $expected, mixed $actual, string $message): void
{
    if ($expected !== $actual) {
        fwrite(STDERR, "FAIL: {$message}\n");
        exit(1);
    }
}

$db = new PDO('sqlite::memory:');
$db->setAttribute(PDO::ATTR_ERRMODE, PDO::ERRMODE_EXCEPTION);
$db->exec('CREATE TABLE scan_history (
    id INTEGER PRIMARY KEY, user_id INTEGER, product_id INTEGER, request_id TEXT,
    review_ids_json TEXT, trust_score REAL, fake_count INTEGER, genuine_count INTEGER,
    uncertain_count INTEGER, risk_level TEXT, duration_ms INTEGER, review_source TEXT, scan_date TEXT
)');
$db->exec('CREATE TABLE reviews (
    id INTEGER PRIMARY KEY, product_id INTEGER, author TEXT, rating REAL, review_text TEXT,
    title TEXT, review_date TEXT, external_review_id TEXT
)');
$db->exec('CREATE TABLE review_analysis (
    id INTEGER PRIMARY KEY, review_id INTEGER, is_fake INTEGER, confidence_score REAL,
    sentiment TEXT, emotion TEXT, toxicity REAL, duplicate_group_id INTEGER, keywords TEXT,
    intent TEXT, grammar_score REAL, classification TEXT, risk_level TEXT, language TEXT,
    fake_reasons TEXT
)');

$requestId = 'manual-' . str_repeat('a', 48);
$db->prepare('INSERT INTO scan_history VALUES (7, 12, 5, ?, ?, 72.5, 1, 1, 0, "Medium Risk", 250, "extension_visible_reviews", "2026-11-30")')
    ->execute([$requestId, '[42,41]']);
$db->exec("INSERT INTO reviews VALUES
    (41, 5, 'Synthetic reviewer A', 5, 'Synthetic genuine review text', '', NULL, 'fixture-a'),
    (42, 5, 'Synthetic reviewer B', 1, 'Synthetic suspicious review text', '', NULL, 'fixture-b'),
    (99, 99, 'Unrelated fixture', 5, 'Must not be returned from another product', '', NULL, 'other-product')");
$db->exec("INSERT INTO review_analysis VALUES
    (501, 41, 0, 12.5, 'positive', 'happy', 0.01, NULL, '[]', 'Feedback', 98, 'Genuine Review', 'Low Risk', 'en', '[]'),
    (502, 42, 1, 88.0, 'negative', 'angry', 0.50, NULL, '[]', 'Feedback', 60, 'Suspicious Review', 'High Risk', '[\"en\"]', '[\"synthetic reason\"]'),
    (599, 99, 1, 95.0, 'negative', 'angry', 0.80, NULL, '[]', 'Feedback', 50, 'Suspicious Review', 'High Risk', 'en', '[\"must not leak\"]')");

$controller = new ScanController($db);
$result = $controller->scanProduct(12, ['client_scan_id' => $requestId]);
assertSameValue(true, $result['success'] ?? false, 'duplicate scan remains a successful idempotent response');
assertSameValue(true, $result['duplicate_request'] ?? false, 'duplicate response is identified');
assertSameValue(2, count($result['results'] ?? []), 'persisted analyzed results are returned');
assertSameValue(42, $result['results'][0]['review_id'] ?? null, 'saved scan review order and association are preserved');
assertSameValue('Synthetic suspicious review text', $result['results'][0]['text'] ?? null, 'review text is paired with its stored analysis');
assertSameValue(1, $result['results'][0]['is_fake'] ?? null, 'classification result is restored');
assertSameValue(['synthetic reason'], $result['results'][0]['fake_reasons'] ?? null, 'stored reasons are decoded');
assertSameValue(41, $result['results'][1]['review_id'] ?? null, 'the next result follows the stored scan association');
assertSameValue(2, $result['metrics']['total_scanned'] ?? null, 'metrics describe returned analyzed rows');
assertSameValue(false, $result['partial_results'] ?? true, 'complete persisted results are not marked partial');
foreach ($result['results'] as $row) {
    if (str_contains($row['text'], 'another product')) {
        fwrite(STDERR, "FAIL: result escaped its product association\n");
        exit(1);
    }
}

$partialRequestId = 'manual-' . str_repeat('b', 48);
$db->prepare('INSERT INTO scan_history VALUES (8, 12, 5, ?, ?, 33.3, 0, 1, 0, "Low Risk", 180, "extension_visible_reviews", "2026-11-30")')
    ->execute([$partialRequestId, '[43,44]']);
$db->exec("INSERT INTO reviews VALUES
    (43, 5, 'Synthetic reviewer C', 4, 'Synthetic partially available result', '', NULL, 'fixture-c'),
    (44, 5, 'Synthetic reviewer D', 5, 'Synthetic missing analysis row', '', NULL, 'fixture-d')");
$db->exec("INSERT INTO review_analysis VALUES
    (503, 43, 0, 15.0, 'positive', 'happy', 0.01, NULL, '[]', 'Feedback', 95, 'Genuine Review', 'Low Risk', 'en', '[]')");
$partial = $controller->scanProduct(12, ['client_scan_id' => $partialRequestId]);
assertSameValue(true, $partial['success'] ?? false, 'a persisted partial result set remains usable');
assertSameValue(true, $partial['partial_results'] ?? false, 'missing associated analysis is identified as partial');
assertSameValue(1, count($partial['results'] ?? []), 'available analysis is returned without inventing missing rows');
assertSameValue(2, $partial['metrics']['expected_count'] ?? null, 'expected associated review count is preserved');
assertSameValue(1, $partial['metrics']['total_scanned'] ?? null, 'returned analyzed count reflects actual rows');

$unavailableRequestId = 'manual-' . str_repeat('c', 48);
$db->prepare('INSERT INTO scan_history VALUES (9, 12, 5, ?, ?, 0, 0, 0, 0, "Unknown", 0, "extension_visible_reviews", "2026-11-30")')
    ->execute([$unavailableRequestId, '[99]']);
$unavailable = $controller->scanProduct(12, ['client_scan_id' => $unavailableRequestId]);
assertSameValue(false, $unavailable['success'] ?? true, 'a saved scan with no scoped result rows is not a false success');
assertSameValue('saved_scan_results_unavailable', $unavailable['error_code'] ?? null, 'missing associated results produce a specific safe failure');

echo "duplicate scan result restoration: PASS\n";
