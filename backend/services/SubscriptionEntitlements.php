<?php
declare(strict_types=1);

require_once __DIR__ . '/BillingProblem.php';

final class SubscriptionEntitlements
{
    public const FEATURE_KEYS = ['screenshot_ocr', 'file_import', 'rag_query', 'marketplace_retrieval'];
    private const FREE_MONTHLY_SCAN_LIMIT = 20;

    public function __construct(private readonly PDO $db) {}

    public function requireFeature(int $userId, string $feature): void
    {
        $paidOnly = array_filter(array_map('trim', explode(',', (string)echotrace_env('ECHOTRACE_BILLING_PAID_FEATURES', ''))),
            static fn(string $key): bool => $key !== '');
        if (array_diff($paidOnly, self::FEATURE_KEYS) || !in_array($feature, self::FEATURE_KEYS, true)) {
            throw new BillingProblem(503, 'Subscription feature policy is unavailable.');
        }
        if (!in_array($feature, $paidOnly, true)) return;

        $state = $this->resolve($this->account($userId), $this->now());
        $flags = json_decode($state['current']['entitlements_json'] ?? '{}', true);
        if ($state['current']['code'] === 'free' || ($flags[$feature] ?? null) !== true) {
            throw new BillingProblem(403, 'This feature requires an eligible subscription.');
        }
    }

    public function account(int $userId, bool $lock = false): ?int
    {
        try {
            $row = $this->one('SELECT id FROM billing_accounts WHERE user_id=?' . ($lock ? ' FOR UPDATE' : ''), [$userId]);
        } catch (PDOException $error) {
            if (($error->errorInfo[1] ?? null) === 1146
                && echotrace_env('ECHOTRACE_BILLING_ENABLED', '0') !== '1'
                && trim((string)echotrace_env('ECHOTRACE_BILLING_PAID_FEATURES', '')) === '') return null;
            throw $error;
        }
        return $row ? (int)$row['id'] : null;
    }

    public function now(): string
    {
        return (string)$this->db->query('SELECT UTC_TIMESTAMP(6)')->fetchColumn();
    }

    public function resolve(?int $accountId, string $now): array
    {
        $terms = $accountId === null ? [] : $this->query(
            "SELECT q.* FROM (
                SELECT p.code, p.display_name, v.id AS plan_version_id, v.billing_interval, v.price_minor, v.currency,
                    v.scan_limit, v.quota_window, v.entitlements_json, t.starts_at, t.expires_at AS original_expiry,
                    LEAST(t.expires_at, COALESCE((
                        SELECT MIN(c.effective_at) FROM billing_change_requests c
                        WHERE c.account_id=t.account_id AND c.request_type='cancel'
                            AND c.status IN ('scheduled','applied')
                            AND (c.effective_at >= t.starts_at OR c.created_at >= t.created_at)
                    ),t.expires_at)) AS expires_at
                FROM billing_subscription_terms t
                JOIN billing_payments b ON b.id=t.payment_id AND b.status='approved'
                JOIN billing_payment_intents i ON i.id=b.intent_id
                JOIN billing_plan_versions v ON v.id=i.plan_version_id
                JOIN billing_plans p ON p.id=v.plan_id AND p.code<>'free'
                WHERE t.account_id=? AND t.expires_at>?
            ) q WHERE q.expires_at>? AND q.expires_at>q.starts_at ORDER BY q.starts_at LIMIT 2",
            [$accountId, $now, $now])->fetchAll(PDO::FETCH_ASSOC);

        $current = null;
        $scheduled = null;
        foreach ($terms as $term) {
            if ($term['starts_at'] <= $now) {
                if ($current !== null) throw new RuntimeException('Conflicting effective subscription terms.');
                $current = $term;
            } else {
                $scheduled ??= $term;
            }
        }
        $current ??= $this->free();
        return ['current' => $current, 'scheduled' => $scheduled, 'window' => self::window($current, $now)];
    }

    private function free(): array
    {
        $free = ['code' => 'free', 'display_name' => 'Free', 'plan_version_id' => null,
            'billing_interval' => 'monthly', 'price_minor' => 0, 'currency' => 'PHP',
            'scan_limit' => self::FREE_MONTHLY_SCAN_LIMIT, 'quota_window' => 'monthly', 'entitlements_json' => '{}',
            'starts_at' => null, 'expires_at' => null];
        try {
            $version = $this->one("SELECT v.id AS plan_version_id, v.quota_window, v.scan_limit
                FROM billing_plans p JOIN billing_plan_versions v ON v.plan_id=p.id
                WHERE p.code='free' AND p.is_available=1 AND v.is_available=1
                    AND v.billing_interval='monthly' AND v.quota_window='monthly' AND v.price_minor=0
                ORDER BY v.version_no DESC LIMIT 1", []);
        } catch (PDOException $error) {
            if (($error->errorInfo[1] ?? null) !== 1146
                || echotrace_env('ECHOTRACE_BILLING_ENABLED', '0') === '1'
                || trim((string)echotrace_env('ECHOTRACE_BILLING_PAID_FEATURES', '')) !== '') throw $error;
            return $free;
        }
        if (!$version || !is_numeric($version['scan_limit'] ?? null)
            || ($version['quota_window'] ?? null) !== 'monthly') {
            return $free;
        }
        return array_merge($free, $version);
    }

    private static function window(array $term, string $now): ?array
    {
        if (!isset($term['scan_limit'], $term['quota_window'])) return null;
        if ($term['quota_window'] === 'term') {
            $start = $term['starts_at'];
            $end = $term['original_expiry']; // A cancellation changes access without changing the ledger key.
        } else {
            $month = new DateTimeImmutable(substr($now, 0, 7) . '-01', new DateTimeZone('UTC'));
            $start = $month->format('Y-m-d H:i:s.u');
            $end = $month->modify('+1 month')->format('Y-m-d H:i:s.u');
        }
        return ['starts_at' => $start, 'ends_at' => $end, 'limit' => (int)$term['scan_limit']];
    }

    public function subscription(int $userId): array
    {
        $account = $this->account($userId);
        $now = $this->now();
        $state = $this->resolve($account, $now);
        $window = $state['window'];
        $used = $reserved = 0;
        if ($account !== null && $window !== null) {
            $row = $this->one("SELECT w.used_scans,
                (SELECT COUNT(*) FROM billing_usage_requests r WHERE r.account_id=w.account_id
                    AND r.usage_window_id=w.id AND r.status='reserved' AND r.reservation_expires_at>?) AS reserved
                FROM billing_usage_windows w WHERE w.account_id=? AND w.starts_at=? AND w.ends_at=?",
                [$now, $account, $window['starts_at'], $window['ends_at']]);
            $used = (int)($row['used_scans'] ?? 0);
            $reserved = (int)($row['reserved'] ?? 0);
        }
        $changes = $account === null ? [] : $this->query("SELECT c.id, c.request_type, c.status,
            c.requested_plan_version_id, c.effective_at, c.created_at
            FROM billing_change_requests c WHERE c.account_id=?
            AND ((c.status='scheduled' AND c.effective_at>? AND (c.request_type='cancel' OR c.effective_at=?))
                OR (c.status='pending' AND (c.request_type='cancel' OR EXISTS (SELECT 1 FROM billing_payment_intents i
                    LEFT JOIN billing_payments b ON b.intent_id=i.id WHERE i.change_request_id=c.id
                    AND ((b.id IS NULL AND i.expires_at>? AND c.expected_account_version=
                        (SELECT a.state_version FROM billing_accounts a WHERE a.id=c.account_id))
                        OR b.status='pending')))))
            ORDER BY c.id DESC LIMIT 50", [$account, $now, $state['scheduled']['starts_at'] ?? null, $now])->fetchAll(PDO::FETCH_ASSOC);
        $history = $account === null ? [] : $this->query("SELECT c.id,c.request_type,c.effective_at,c.created_at,
            CASE WHEN c.status='scheduled' AND c.effective_at<=? THEN 'applied' ELSE c.status END AS status,
            p.display_name AS plan_name
            FROM billing_change_requests c LEFT JOIN billing_plan_versions v ON v.id=c.requested_plan_version_id
            LEFT JOIN billing_plans p ON p.id=v.plan_id WHERE c.account_id=?
            AND (c.status IN ('applied','cancelled','rejected') OR (c.status='scheduled' AND c.effective_at<=?))
            ORDER BY c.id DESC LIMIT 50", [$now, $account, $now])->fetchAll(PDO::FETCH_ASSOC);
        $canCancel = $state['current']['code'] !== 'free' && $state['scheduled'] === null
            && !array_filter($changes, static fn(array $change): bool => $change['request_type'] === 'cancel')
            && !$this->one("SELECT id FROM billing_payments WHERE account_id=? AND status='pending' LIMIT 1", [$account]);
        $public = array_flip(['code','display_name','plan_version_id','billing_interval','starts_at','expires_at','price_minor','currency']);
        return ['current' => array_intersect_key($state['current'], $public),
            'scheduled' => $state['scheduled'] === null ? null : array_intersect_key($state['scheduled'], $public),
            'pending_changes' => $changes,
            'change_history' => $history, 'can_cancel' => $canCancel,
            'quota' => ($window ?? ['starts_at' => null, 'ends_at' => null, 'limit' => null])
                + ['used' => $used, 'reserved' => $reserved,
                    'remaining' => $window === null ? null : max(0, $window['limit'] - $used - $reserved)]];
    }

    private function one(string $sql, array $params): array|false
    {
        return $this->query($sql, $params)->fetch(PDO::FETCH_ASSOC);
    }

    private function query(string $sql, array $params): PDOStatement
    {
        $statement = $this->db->prepare($sql);
        $statement->execute($params);
        return $statement;
    }
}
