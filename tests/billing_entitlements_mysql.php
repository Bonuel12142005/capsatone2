<?php
declare(strict_types=1);

// Shares the validated disposable MySQL and loopback servers of billing_backend_mysql.php.
if (!isset($legacy, $configure, $before, $renewId, $first, $second)) {
    throw new RuntimeException('Run this test through the isolated billing backend fixture.');
}

$statusFor = static fn(int $user): array =>
    jsonResponse(handle($first, 'billing/subscription', $user), 200, 'Read subscription');
$quotaFor = static fn(int $user): array => $statusFor($user)['quota'];
$scanBody = static fn(string $key, string $review): array => [
    'client_scan_id' => $key, 'platform' => 'shopee', 'title' => 'Isolated quota fixture',
    'external_id' => $key, 'url' => 'https://example.test/fixture', 'reviews' => [['text' => $review]],
    'quota' => 9000, 'plan' => 'premium_business', 'user_id' => 2, 'role' => 'admin',
];
$manual = static fn(string $review): array => ['source' => 'manual_paste', 'reviews' => [['text' => $review]]];
$assertScan = static function (int $user, string $key, string $review, int $httpStatus) use ($first, $scanBody): array {
    return jsonResponse(handle($first, 'scan', $user, $scanBody($key, $review)), $httpStatus, $key);
};
$aiCalls = static function () use ($fixture): int {
    $log = $fixture . '/mock-ai-calls.log';
    return is_file($log) ? count(file($log, FILE_IGNORE_NEW_LINES)) : 0;
};

http(handle($first, 'scan', null, $scanBody('fixture-anonymous-scan', 'anonymous')), 401, 'Anonymous scan blocked');
check($statusFor(3)['current']['code'] === 'free' && $quotaFor(3)['limit'] === 20
    && $quotaFor(3)['starts_at'] !== null && $quotaFor(3)['ends_at'] !== null,
    'Free defaults to an explicit 20-scan calendar-month quota');
check($statusFor(1)['current']['code'] === 'free', 'Rejected payment grants no access');
check($statusFor(5)['current']['code'] === 'free', 'Expired term grants no access');
check($statusFor(2)['current']['code'] === 'basic_pro' && $quotaFor(2)['limit'] === 3
    && $statusFor(2)['scheduled']['starts_at'] === $current['expires_at'], 'Approved term and scheduled renewal exposed');
check(jsonResponse(handle($first, 'rag/query', 3, ['query'=>'fixture']), 200, 'RAG retains default access')['success'],
    'Unconfigured feature remains available');

$db->exec("UPDATE billing_plan_versions SET entitlements_json=JSON_OBJECT('rag_query',CAST('true' AS JSON)) WHERE id=1");
$configure(false, null, 'rag_query,screenshot_ocr,file_import,marketplace_retrieval');
check(jsonResponse(handle($first, 'rag/query', 2, ['query'=>'fixture']), 200, 'Approved plan grants configured feature')['success'],
    'Existing entitlements survive turning off new billing writes');
foreach (['rag/query', 'scan/screenshot-ocr', 'scan/uploaded-reviews','scan/manual'] as $endpoint) {
    http(handle($first, $endpoint, 3, ['plan'=>'basic_pro', 'preview'=>true]), 403, "Free feature denied on $endpoint");
}
http(handle($first, 'scan/screenshot-ocr', 2, []), 403, 'Paid feature needs explicit true flag');
$configure(false, null, 'rag_qurey');
http(handle($first, 'rag/query', 3, ['query'=>'fixture']), 503, 'Invalid paid-only policy fails closed');
$configure(false);

// Exercise the code fallback with no configured Free catalog version. These users
// are isolated to this disposable fixture and do not affect later quota cases.
check($statusFor(14)['current']['code'] === 'free' && $quotaFor(14)['limit'] === 20,
    'Missing paid-plan configuration resolves to bounded Free quota, never unlimited');
for ($scanNumber = 1; $scanNumber <= 20; $scanNumber++) {
    $assertScan(14, sprintf('fixture-free-monthly-%02d', $scanNumber), "Free monthly scan $scanNumber", 200);
}
check($quotaFor(14)['used'] === 20 && $quotaFor(14)['remaining'] === 0,
    'Free monthly quota allows the 20th scan and consumes exactly 20 slots');
$freeOverLimit = $assertScan(14, 'fixture-free-monthly-21', 'Free scan beyond monthly limit', 429);
check(($freeOverLimit['error_code'] ?? null) === 'scan_quota_exhausted'
    && $quotaFor(14)['used'] === 20 && $quotaFor(14)['remaining'] === 0,
    'Free monthly quota blocks the 21st scan');

$db->prepare('INSERT INTO billing_accounts (user_id) VALUES (?)')->execute([15]);
$resetAccount = (int)$db->lastInsertId();
$utc = new DateTimeZone('UTC');
$currentMonthStart = new DateTimeImmutable('first day of this month 00:00:00', $utc);
$previousMonthStart = $currentMonthStart->modify('-1 month');
$insertOldWindow = $db->prepare('INSERT INTO billing_usage_windows
    (account_id,starts_at,ends_at,scan_limit,used_scans) VALUES (?,?,?,?,20)');
$insertOldWindow->execute([$resetAccount, $previousMonthStart->format('Y-m-d H:i:s.u'),
    $currentMonthStart->format('Y-m-d H:i:s.u'), 20]);
check($quotaFor(15)['limit'] === 20 && $quotaFor(15)['used'] === 0 && $quotaFor(15)['remaining'] === 20,
    'Calendar-month change starts a fresh Free quota window');
$assertScan(15, 'fixture-free-month-reset', 'Free scan after calendar reset', 200);
check($quotaFor(15)['used'] === 1 && $quotaFor(15)['remaining'] === 19,
    'Scan after monthly reset is counted in the new calendar window');

$db->prepare('INSERT INTO billing_accounts (user_id) VALUES (?)')->execute([16]);
$unconfiguredAccount = (int)$db->lastInsertId();
$db->prepare('INSERT INTO billing_usage_windows
    (account_id,starts_at,ends_at,scan_limit,used_scans) VALUES (?,?,?,?,20)')
    ->execute([$unconfiguredAccount, $currentMonthStart->format('Y-m-d H:i:s.u'),
        $currentMonthStart->modify('+1 month')->format('Y-m-d H:i:s.u'), 20]);
check($statusFor(16)['current']['code'] === 'free' && $quotaFor(16)['limit'] === 20
    && $quotaFor(16)['remaining'] === 0,
    'Unconfigured or unavailable paid plan resolves to the bounded exhausted Free quota');
$unconfiguredOverLimit = $assertScan(16, 'fixture-missing-paid-plan-over-limit', 'No paid plan quota configured', 429);
check(($unconfiguredOverLimit['error_code'] ?? null) === 'scan_quota_exhausted',
    'Missing paid-plan configuration cannot silently grant unlimited scans');

$db->exec("UPDATE billing_plans SET is_available=1 WHERE code='free';
    INSERT INTO billing_plan_versions (plan_id,version_no,billing_interval,price_minor,currency,scan_limit,quota_window,entitlements_json,is_available)
    SELECT id,1,'monthly',0,'PHP',1,'monthly','{}',1 FROM billing_plans WHERE code='free'");

$configure(true);
$enabledExtension = $assertScan(12, 'fixture-enabled-valid-extension', 'Enabled extension quota fixture', 200);
$enabledManual = jsonResponse(handle($first, 'scan/manual-reviews', 13,
    $manual('Enabled manual quota fixture')), 200, 'Enabled manual scan succeeds with valid quota schema');
check(($enabledExtension['success'] ?? false) === true && ($enabledManual['success'] ?? false) === true
    && $quotaFor(12)['used'] === 1 && $quotaFor(13)['used'] === 1,
    'Enabled quota enforcement reserves and consumes slots for extension and manual scans');
$enabledLimit = $assertScan(12, 'fixture-enabled-valid-extension-over-limit', 'Must remain quota limited', 429);
check(($enabledLimit['error_code'] ?? '') === 'scan_quota_exhausted',
    'Enabled valid schema continues enforcing the configured quota');
$configure(false);

$failed = $assertScan(3, 'fixture-failure-retry', 'fixture-ai-failure', 422);
check($failed['error_code'] === 'ai_model_unavailable' && $quotaFor(3)['reserved'] === 0
    && $quotaFor(3)['remaining'] === 1, 'AI failure releases reservation');
check($db->query("SELECT status FROM billing_usage_requests WHERE request_id='fixture-failure-retry'")->fetchColumn() === 'released',
    'Failed scan leaves a reusable released row');
$db->exec("CREATE TRIGGER fixture_block_scan_write BEFORE INSERT ON scan_history FOR EACH ROW
    BEGIN IF NEW.request_id='fixture-persistence-retry' AND NEW.trust_score=100 THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='fixture scan insert failure'; END IF; END");
$failed = $assertScan(3, 'fixture-persistence-retry', 'Successful AI before SQL failure', 422);
check($failed['error_code'] === 'persistence_failure' && $quotaFor(3)['remaining'] === 1
    && !(int)$db->query("SELECT COUNT(*) FROM products WHERE external_id='fixture-persistence-retry'")->fetchColumn(),
    'Persistence failure rolls back partial scan and releases the reservation');

$analyzed = $aiCalls();
$multi = curl_multi_init();
$parallel = [
    handle($first, 'scan', 3, $scanBody('fixture-concurrent-direct','fixture-concurrent-direct')),
    handle($second, 'scan/manual-reviews', 3, $manual('fixture-concurrent-manual')),
];
foreach ($parallel as $curl) curl_multi_add_handle($multi, $curl);
do {
    check(curl_multi_exec($multi, $running) === CURLM_OK, 'Run parallel scan requests');
    if ($running && curl_multi_select($multi, 1) === -1) usleep(10000);
} while ($running);
$codes = [];
foreach ($parallel as $curl) {
    check(curl_errno($curl) === 0, 'Parallel scan request completed');
    $status = curl_getinfo($curl, CURLINFO_RESPONSE_CODE);
    $codes[] = $status;
    $response = json_decode(curl_multi_getcontent($curl), true, 512, JSON_THROW_ON_ERROR);
    if ($status === 200) $winner = $response;
    else check($response['error_code'] === 'scan_quota_exhausted', 'Parallel loser denied by quota');
    curl_multi_remove_handle($multi, $curl);
}
curl_multi_close($multi);
sort($codes);
check($codes === [200,429] && $aiCalls() === $analyzed + 1, 'Exactly one concurrent direct/manual scan reaches AI');
check($quotaFor(3)['used'] === 1 && $quotaFor(3)['remaining'] === 0 && $quotaFor(3)['reserved'] === 0,
    'Successful persistence finalized one slot');

$direct = $assertScan(3, 'fixture-direct-denied', 'Different direct scan', 429);
check($direct['error_code'] === 'scan_quota_exhausted', 'Direct API cannot bypass quota');
http(handle($first, 'scan/manual-reviews', 3, $manual('Different manual scan')), 429, 'Manual review API cannot bypass quota');
$csv = $fixture . '/quota-review-upload.csv';
file_put_contents($csv, "review_text,rating\nIsolated review upload,5\n");
$upload = ['file' => new CURLFile($csv, 'text/csv', 'reviews.csv'), 'mapping' => '{"text":"review_text","rating":"rating"}'];
$preview = jsonResponse(handle($first, 'scan/uploaded-reviews', 3, $upload + ['preview'=>'true'], true), 200,
    'Preview does not require a scan slot');
check($preview['success'], 'Preview still works after exhausting the scan limit');
http(handle($first, 'scan/uploaded-reviews', 3, $upload, true), 429, 'Uploaded analysis cannot bypass the scan limit');
$replay = $winner['client_scan_id'] === 'fixture-concurrent-direct'
    ? $assertScan(3, strtoupper($winner['client_scan_id']), 'Case variant replay', 200)
    : jsonResponse(handle($first, 'scan/manual-reviews', 3, $manual('fixture-concurrent-manual')), 200, 'Manual replay');
check((int)$replay['scan_id'] === (int)$winner['scan_id'] && count($replay['results']) === 1
    && $quotaFor(3)['used'] === 1 && $aiCalls() === $analyzed + 1, 'Replay returned persisted results with no AI work or double charge');
$withOtherAccount = $assertScan(2, $winner['client_scan_id'], 'Same key belongs to separate account', 200);
check((int)$withOtherAccount['scan_id'] !== (int)$winner['scan_id'] && $quotaFor(2)['used'] === 1
    && $quotaFor(3)['used'] === 1, 'Same client ID on another account cannot replay or consume the owner quota');

// Reproduce the post-delete link state without issuing destructive SQL.
$scanId = (int)$winner['scan_id'];
$db->exec("UPDATE scan_history SET request_id=NULL WHERE id=$scanId AND user_id=3;
    UPDATE billing_usage_requests SET scan_id=NULL WHERE scan_id=$scanId");
$deleteRule = $db->query("SELECT DELETE_RULE FROM information_schema.REFERENTIAL_CONSTRAINTS
    WHERE CONSTRAINT_SCHEMA=DATABASE() AND CONSTRAINT_NAME='fk_bill_usage_scan'")->fetchColumn();
check($deleteRule === 'SET NULL' && $quotaFor(3)['remaining'] === 0, 'Scan removal leaves consumed usage intact');
$assertScan(3, $winner['client_scan_id'], 'Removed report cannot recycle request', 409);

$account = (int)$db->query('SELECT id FROM billing_accounts WHERE user_id=2')->fetchColumn();
$window = (int)$db->query("SELECT id FROM billing_usage_windows WHERE account_id=$account")->fetchColumn();
$db->exec("INSERT INTO billing_usage_requests (account_id,usage_window_id,request_id,reservation_expires_at)
    VALUES ($account,$window,'fixture-abandoned-scan',UTC_TIMESTAMP(6)-INTERVAL 1 SECOND);
    UPDATE billing_usage_windows SET reserved_scans=reserved_scans+1 WHERE id=$window");
check($quotaFor(2)['reserved'] === 0, 'Expired reservation excluded from visible remaining quota');
$assertScan(2, 'fixture-abandoned-scan', 'Recovery after abandoned reservation', 200);
check($quotaFor(2)['used'] === 2 && $quotaFor(2)['reserved'] === 0, 'Abandoned lease reclaimed and retried');

$ledger = new ScanQuota($db);
$oldLease = $ledger->reserve(2, 'fixture-stale-worker');
$oldLease['expires_at'] = '2000-01-01 00:00:00.000000';
$db->prepare('UPDATE billing_usage_requests SET reservation_expires_at=? WHERE id=?')
    ->execute([$oldLease['expires_at'], $oldLease['id']]);
$newLease = $ledger->reserve(2, 'fixture-stale-worker');
check($oldLease['id'] === $newLease['id'] && $oldLease['expires_at'] !== $newLease['expires_at'], 'Recovered lease has new fence');
$ledger->release(2, $oldLease);
check($quotaFor(2)['reserved'] === 1, 'Stale worker cannot release replacement lease');
$db->beginTransaction();
try {
    $ledger->lockForPersistence(2, $oldLease);
    try {
        $ledger->finalize($oldLease, (int)$withOtherAccount['scan_id']);
        throw new RuntimeException('Stale worker finalized a replacement lease.');
    } catch (BillingProblem $error) {
        check($error->status === 409, 'Stale worker cannot finalize a replacement lease');
    }
} finally {
    $db->rollBack();
}
$ledger->release(2, $newLease);

$db->exec("SET @fixture_renewal_boundary=UTC_TIMESTAMP(6)-INTERVAL 1 SECOND;
    UPDATE billing_subscription_terms SET starts_at=UTC_TIMESTAMP(6)-INTERVAL 2 DAY, expires_at=@fixture_renewal_boundary
        WHERE payment_id=$payment;
    UPDATE billing_subscription_terms SET starts_at=@fixture_renewal_boundary WHERE payment_id=$renewId");
$renewed = $statusFor(2);
check($renewed['current']['starts_at'] !== $current['starts_at'] && $renewed['scheduled'] === null,
    'Scheduled term becomes effective after boundary without a status write');
$db->exec("UPDATE billing_subscription_terms SET starts_at='{$current['starts_at']}',expires_at='{$current['expires_at']}'
        WHERE payment_id=$payment;
    UPDATE billing_subscription_terms SET starts_at='{$current['expires_at']}' WHERE payment_id=$renewId");

$db->exec("INSERT INTO billing_change_requests (account_id,request_type,status,expected_account_version,effective_at)
    SELECT id,'cancel','scheduled',state_version,'{$current['expires_at']}' FROM billing_accounts WHERE id=$account");
$cancelled = $statusFor(2);
check($cancelled['current']['code'] === 'basic_pro' && $cancelled['scheduled'] === null
    && array_column($cancelled['pending_changes'], 'request_type') === ['cancel'],
    'Cancellation retains current access and suppresses future renewal');
$db->exec("UPDATE billing_plan_versions SET quota_window='term' WHERE id=1");
$termWindow = $quotaFor(2);
check($termWindow['starts_at'] === $current['starts_at'] && $termWindow['ends_at'] === $current['expires_at'],
    'Term-based policy uses original approved term bounds');
$db->exec("UPDATE billing_change_requests SET effective_at=UTC_TIMESTAMP(6)-INTERVAL 1 SECOND,status='applied'
    WHERE account_id=$account AND request_type='cancel';
    UPDATE billing_subscription_terms SET starts_at=UTC_TIMESTAMP(6)-INTERVAL 2 DAY WHERE payment_id=$payment");
check($statusFor(2)['current']['code'] === 'free' && $statusFor(2)['scheduled'] === null, 'Applied cancellation returns to Free');

$after = $legacy();
check($after[0] === $before[0], 'Existing accounts and roles preserved');
foreach ([1,2,3,4] as $i) {
    check(array_values(array_filter($after[$i], static fn(array $row): bool => (int)$row['id'] === 1)) === $before[$i],
        'Existing product/review/scan/report rows preserved');
}
echo "PASS Phase 3 Free/paid/rejected/expired/renewal/cancel access, feature gates, quota release/finalize/replay, and retained ledger.\n";
echo "PASS Phase 3 concurrent direct/manual reservations (200/429, one AI call), account isolation, and legacy row preservation.\n";
