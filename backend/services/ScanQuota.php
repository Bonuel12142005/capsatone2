<?php
declare(strict_types=1);

require_once __DIR__ . '/SubscriptionEntitlements.php';
require_once __DIR__ . '/BillingMigrations.php';

final class ScanQuota
{
    private readonly SubscriptionEntitlements $entitlements;

    public function __construct(private readonly PDO $db)
    {
        $this->entitlements = new SubscriptionEntitlements($db);
    }

    public function reserve(int $userId, string $requestId): ?array
    {
        try {
            BillingMigrations::validateCurrentSchema($this->db);
        } catch (RuntimeException $error) {
            $enforcementEnabled = echotrace_env('ECHOTRACE_BILLING_ENABLED', '0') === '1'
                || trim((string)echotrace_env('ECHOTRACE_BILLING_PAID_FEATURES', '')) !== '';
            if (!$enforcementEnabled) {
                // Legacy installations have no billing ledger. Keep the established
                // scan path working while billing and paid-feature enforcement are off.
                return null;
            }
            throw new BillingProblem(503,
                'A complete billing quota schema is required while quota enforcement is enabled.');
        }

        $account = $this->entitlements->account($userId);
        if ($this->entitlements->resolve($account, $this->entitlements->now())['window'] === null) {
            throw new BillingProblem(503, 'A valid monthly scan quota is not configured for this plan. Scanning is disabled until an administrator configures one.');
        }

        $result = $this->transaction(function () use ($userId, $requestId, $account): array|BillingProblem|null {
            if ($account === null) {
                $this->execute('INSERT INTO billing_accounts (user_id) VALUES (?) ON DUPLICATE KEY UPDATE id=id', [$userId]);
            }
            $account = $this->entitlements->account($userId, true);
            if ($account === null) throw new BillingProblem(403, 'Scan account is unavailable.');

            $now = $this->entitlements->now();
            // Scan history uses a case-insensitive request key. Match that identity in the binary ledger.
            $requestId = strtolower($requestId);
            $request = $this->one('SELECT * FROM billing_usage_requests WHERE account_id=? AND request_id=?', [$account, $requestId]);
            if ($request && ($request['status'] === 'consumed'
                || ($request['status'] === 'reserved' && $request['reservation_expires_at'] > $now))) {
                return new BillingProblem(409, 'This scan request is running or was already completed.');
            }
            if ($request && $request['status'] === 'reserved') $this->releaseRow($request);

            $period = $this->entitlements->resolve($account, $now)['window'];
            if ($period === null) {
                throw new BillingProblem(503, 'A valid scan quota is not configured for this plan. Scanning is disabled until an administrator configures one.');
            }

            if ($this->one('SELECT id FROM scan_history WHERE user_id=? AND request_id=?', [$userId, $requestId])) {
                return new BillingProblem(409, 'This scan request was already completed.');
            }

            $window = $this->one('SELECT id FROM billing_usage_windows WHERE account_id=? AND starts_at=? AND ends_at=?',
                [$account, $period['starts_at'], $period['ends_at']]);
            if (!$window) {
                $this->execute('INSERT INTO billing_usage_windows (account_id,starts_at,ends_at,scan_limit) VALUES (?,?,?,?)',
                    [$account, $period['starts_at'], $period['ends_at'], $period['limit']]);
                $window = ['id' => (int)$this->db->lastInsertId()];
            }
            $windowId = (int)$window['id'];

            // Account lock serializes writers. Reclaim a bounded batch, prioritizing the active window.
            $this->recover($account, $windowId, $now, true);
            $this->recover($account, $windowId, $now, false);
            $changed = $this->execute('UPDATE billing_usage_windows SET reserved_scans=reserved_scans+1,scan_limit=?
                WHERE id=? AND account_id=? AND used_scans+reserved_scans<?',
                [$period['limit'], $windowId, $account, $period['limit']])->rowCount();
            if ($changed !== 1) return new BillingProblem(429, 'Scan quota is exhausted for the current window.');

            $lease = $this->one('SELECT GREATEST(TIMESTAMPADD(MINUTE,5,?),TIMESTAMPADD(MICROSECOND,1,?)) AS expires_at',
                [$now, $request['reservation_expires_at'] ?? $now])['expires_at'];
            if ($request) {
                $requestRow = (int)$request['id'];
                $this->execute("UPDATE billing_usage_requests SET usage_window_id=?,status='reserved',
                    reservation_expires_at=? WHERE id=?", [$windowId, $lease, $requestRow]);
            } else {
                $this->execute('INSERT INTO billing_usage_requests (account_id,usage_window_id,request_id,reservation_expires_at)
                    VALUES (?,?,?,?)', [$account, $windowId, $requestId, $lease]);
                $requestRow = (int)$this->db->lastInsertId();
            }
            return ['account_id' => $account, 'id' => $requestRow, 'expires_at' => $lease];
        });
        if ($result instanceof BillingProblem) throw $result;
        return $result;
    }

    public function lockForPersistence(int $userId, array $lease): void
    {
        if (!$this->db->inTransaction() || $this->entitlements->account($userId, true) !== $lease['account_id']) {
            throw new BillingProblem(409, 'The scan reservation no longer belongs to this account.');
        }
    }

    public function finalize(array $lease, int $scanId): void
    {
        // Caller owns the account lock and the scan persistence transaction.
        $request = $this->leasedRow($lease, true);
        if (!$request) throw new BillingProblem(409, 'The scan reservation expired. Retry the scan.');
        $this->execute("UPDATE billing_usage_requests SET status='consumed',scan_id=? WHERE id=?", [$scanId, $request['id']]);
        if ($this->execute('UPDATE billing_usage_windows SET used_scans=used_scans+1,reserved_scans=reserved_scans-1
            WHERE id=? AND reserved_scans>0', [$request['usage_window_id']])->rowCount() !== 1) {
            throw new RuntimeException('Scan quota counters are inconsistent.');
        }
    }

    public function release(int $userId, array $lease): void
    {
        $this->transaction(function () use ($userId, $lease): void {
            if ($this->entitlements->account($userId, true) !== $lease['account_id']) return;
            $row = $this->leasedRow($lease, false);
            if ($row) $this->releaseRow($row);
        });
    }

    private function leasedRow(array $lease, bool $unexpired): array|false
    {
        return $this->one("SELECT id,usage_window_id FROM billing_usage_requests
            WHERE id=? AND account_id=? AND status='reserved' AND reservation_expires_at=?"
            . ($unexpired ? ' AND reservation_expires_at>UTC_TIMESTAMP(6)' : ''),
            [$lease['id'], $lease['account_id'], $lease['expires_at']]);
    }

    private function recover(int $account, int $window, string $now, bool $current): void
    {
        $comparison = $current ? '=' : '<>';
        $rows = $this->execute("SELECT id,usage_window_id FROM billing_usage_requests
            WHERE account_id=? AND usage_window_id $comparison ? AND status='reserved' AND reservation_expires_at<=?
            ORDER BY reservation_expires_at,id LIMIT 32", [$account, $window, $now])->fetchAll(PDO::FETCH_ASSOC);
        foreach ($rows as $row) $this->releaseRow($row);
    }

    private function releaseRow(array $request): void
    {
        $this->execute("UPDATE billing_usage_requests SET status='released' WHERE id=?", [$request['id']]);
        if ($this->execute('UPDATE billing_usage_windows SET reserved_scans=reserved_scans-1
            WHERE id=? AND reserved_scans>0', [$request['usage_window_id']])->rowCount() !== 1) {
            throw new RuntimeException('Scan quota counters are inconsistent.');
        }
    }

    private function one(string $sql, array $params): array|false
    {
        return $this->execute($sql, $params)->fetch(PDO::FETCH_ASSOC);
    }

    private function execute(string $sql, array $params): PDOStatement
    {
        $statement = $this->db->prepare($sql);
        $statement->execute($params);
        return $statement;
    }

    private function transaction(callable $operation): mixed
    {
        $this->db->beginTransaction();
        try {
            $result = $operation();
            $this->db->commit();
            return $result;
        } catch (Throwable $error) {
            if ($this->db->inTransaction()) $this->db->rollBack();
            throw $error;
        }
    }
}
