<?php
declare(strict_types=1);

require_once __DIR__ . '/BillingProofStore.php';
require_once __DIR__ . '/SubscriptionEntitlements.php';
require_once __DIR__ . '/../models/Notification.php';

final class BillingService
{
    private const MIN_PAID_PRICE_MINOR = 2000;
    private const MAX_PAID_PRICE_MINOR = 5000;
    private const BILLING_SCHEMA_TABLES = [
        'billing_plans', 'billing_plan_versions', 'billing_accounts',
        'billing_change_requests', 'billing_payment_methods', 'billing_payment_intents',
        'billing_payments', 'billing_payment_proofs', 'billing_subscription_terms',
        'billing_usage_windows', 'billing_usage_requests', 'billing_audit_events',
    ];

    public function __construct(private readonly PDO $db) {}

    private function hasBillingSchema(): bool
    {
        $tables = self::BILLING_SCHEMA_TABLES;
        $marks = implode(',', array_fill(0, count($tables), '?'));
        $query = $this->execute(
            "SELECT COUNT(*) FROM information_schema.TABLES
             WHERE TABLE_SCHEMA=DATABASE() AND TABLE_TYPE='BASE TABLE' AND TABLE_NAME IN ($marks)",
            $tables
        );
        return (int)$query->fetchColumn() === count($tables);
    }

    public function plans(): array
    {
        $plans = $this->execute("SELECT v.id AS plan_version_id, p.code, p.display_name,
            v.billing_interval, v.price_minor, v.currency, v.scan_limit, v.quota_window, v.entitlements_json
            FROM billing_plan_versions v JOIN billing_plans p ON p.id = v.plan_id
            WHERE p.is_available = 1 AND v.is_available = 1 AND p.code <> 'free'
            AND v.billing_interval='monthly' AND v.currency='PHP' AND v.price_minor BETWEEN ? AND ?
            ORDER BY p.id, v.billing_interval, v.version_no DESC",
            [self::MIN_PAID_PRICE_MINOR, self::MAX_PAID_PRICE_MINOR])->fetchAll();
        $methods = $this->db->query("SELECT id AS payment_method_id, rail, display_name
            FROM billing_payment_methods WHERE is_available = 1 AND CHAR_LENGTH(TRIM(instructions)) > 0
            ORDER BY rail, id")->fetchAll();
        return ['plans' => $plans, 'payment_methods' => $methods];
    }

    public function quote(int $userId, int $planId, int $methodId): array
    {
        // Do not expose transfer instructions unless proof intake is usable.
        $this->proofStore();
        return $this->transaction(function () use ($userId, $planId, $methodId): array {
            $this->execute('INSERT INTO billing_accounts (user_id) VALUES (?) ON DUPLICATE KEY UPDATE id=id', [$userId]);
            $account = $this->one('SELECT id, user_id, state_version FROM billing_accounts WHERE user_id=? FOR UPDATE', [$userId]);
            $this->requireActiveUser($userId);
            $this->requireNoPendingPayment((int)$account['id']);
            $this->requireNoScheduledTerm((int)$account['id']);
            $requestedVersion = $this->one('SELECT billing_interval FROM billing_plan_versions WHERE id=?', [$planId]);
            if ($requestedVersion && $requestedVersion['billing_interval'] === 'yearly') throw self::monthlyOnly();
            $plan = $this->one("SELECT v.price_minor, v.currency, p.code FROM billing_plan_versions v
                JOIN billing_plans p ON p.id=v.plan_id
                WHERE v.id=? AND p.is_available=1 AND v.is_available=1 AND p.code<>'free'
                    AND v.billing_interval='monthly' AND v.currency='PHP' AND v.price_minor BETWEEN ? AND ? FOR SHARE",
                [$planId, self::MIN_PAID_PRICE_MINOR, self::MAX_PAID_PRICE_MINOR]);
            $method = $this->one("SELECT rail, display_name, instructions FROM billing_payment_methods
                WHERE id=? AND is_available=1 AND CHAR_LENGTH(TRIM(instructions))>0 FOR SHARE", [$methodId]);
            if (!$plan || !$method) throw new BillingProblem(422, 'The plan version or payment method is unavailable.');
            $active = $this->currentTerm((int)$account['id']);
            $rank = ['free' => 0, 'basic_pro' => 1, 'premium_business' => 2];
            $requestType = 'subscribe';
            if ($active) {
                $requestType = $active['code'] === $plan['code'] ? 'renew'
                    : (isset($rank[$plan['code']], $rank[$active['code']])
                        ? ($rank[$plan['code']] > $rank[$active['code']] ? 'upgrade' : 'downgrade')
                        : 'subscribe');
            }
            $this->execute('INSERT INTO billing_change_requests
                (account_id, requested_plan_version_id, request_type, expected_account_version)
                VALUES (?,?,?,?)', [$account['id'], $planId, $requestType, $account['state_version']]);
            $changeId = $this->db->lastInsertId();
            $this->execute('INSERT INTO billing_payment_intents
                (account_id, change_request_id, plan_version_id, payment_method_id, amount_minor, currency, expires_at)
                VALUES (?,?,?,?,?,?,DATE_ADD(UTC_TIMESTAMP(6), INTERVAL 30 MINUTE))',
                [$account['id'], $changeId, $planId, $methodId, $plan['price_minor'], $plan['currency']]);
            $id = $this->db->lastInsertId();
            $expiry = $this->one('SELECT expires_at FROM billing_payment_intents WHERE id=?', [$id]);
            return ['intent_id' => $id, 'plan_version_id' => $planId, 'payment_method_id' => $methodId,
                'amount_minor' => (string)$plan['price_minor'], 'currency' => $plan['currency'],
                'expires_at' => $expiry['expires_at'], 'payment_method' => $method,
                'effective_at_if_approved' => $active['expires_at'] ?? null];
        });
    }

    public function submit(int $userId, int $intentId, int $methodId, string $amount, string $currency, string $reference, array $file): array
    {
        $owner = $this->one('SELECT a.id, v.billing_interval FROM billing_accounts a
            JOIN billing_payment_intents i ON i.account_id=a.id
            JOIN billing_plan_versions v ON v.id=i.plan_version_id
            WHERE a.user_id=? AND i.id=?', [$userId, $intentId]);
        if (!$owner) throw new BillingProblem(404, 'Payment intent not found.');
        if ($owner['billing_interval'] !== 'monthly') throw self::monthlyOnly();

        $reference = self::reference($reference);
        $store = $this->proofStore();
        $proof = $store->sanitizeUpload($file);
        $key = null;
        $commitAttempted = false;
        try {
            $this->db->beginTransaction();
            $account = $this->lockAccount((int)$owner['id']);
            if ((int)$account['user_id'] !== $userId) throw new BillingProblem(404, 'Payment intent not found.');
            $this->requireActiveUser($userId);
            $intent = $this->one("SELECT i.*, c.status AS change_status, c.expected_account_version,
                m.rail, m.reference_namespace, (i.expires_at <= UTC_TIMESTAMP(6)) AS expired
                FROM billing_payment_intents i JOIN billing_change_requests c ON c.id=i.change_request_id
                JOIN billing_payment_methods m ON m.id=i.payment_method_id
                WHERE i.id=? AND i.account_id=? FOR UPDATE", [$intentId, $account['id']]);
            if (!$intent) throw new BillingProblem(404, 'Payment intent not found.');
            if ((int)$intent['expired'] === 1) throw new BillingProblem(409, 'Payment intent has expired.');
            if ((int)$intent['payment_method_id'] !== $methodId || (string)$intent['amount_minor'] !== $amount
                || $intent['currency'] !== $currency) {
                throw new BillingProblem(422, 'Payment amount, currency or method does not match the quote.');
            }
            $this->requireCurrentChange($account, $intent);
            $this->requireNoPendingPayment((int)$account['id']);
            $this->execute('INSERT INTO billing_payments
                (account_id, intent_id, payment_method_id, rail, reference_namespace, reference_normalized)
                VALUES (?,?,?,?,?,?)', [$account['id'], $intentId, $methodId, $intent['rail'], $intent['reference_namespace'], $reference]);
            $id = $this->db->lastInsertId();
            $key = $store->put($proof['bytes']);
            $this->execute("INSERT INTO billing_payment_proofs
                (payment_id, proof_version, object_key, sha256, mime_type, size_bytes, validation_status)
                VALUES (?,1,?,?,?,?,'validated')",
                [$id, $key, hash('sha256', $proof['bytes'], true), $proof['mime'], strlen($proof['bytes'])]);
            $this->audit((int)$account['id'], $userId, 'payment_submitted', $id, ['status' => 'pending']);
            $commitAttempted = true;
            $this->db->commit();
            return ['payment_id' => $id, 'status' => 'pending'];
        } catch (Throwable $error) {
            if ($this->db->inTransaction()) $this->db->rollBack();
            // A failed commit may have reached MySQL. Keep the file for reconciliation.
            if (!$commitAttempted && $key !== null) $store->discard($key);
            if ($error instanceof PDOException && (int)($error->errorInfo[1] ?? 0) === 1062) {
                if (str_contains(strtolower((string)($error->errorInfo[2] ?? '')), 'uq_bill_proof_sha256')) {
                    throw new BillingProblem(409, 'This payment proof has already been submitted for another payment.');
                }
                throw new BillingProblem(409, 'Payment intent or transaction reference was already submitted.');
            }
            throw $error;
        }
    }

    public function decision(int $adminId, int $paymentId, string $decision, string $reason, array $verification): array
    {
        if (!in_array($decision, ['approve', 'reject'], true) || strlen($reason) > 500
            || ($decision === 'reject' && trim($reason) === '')) {
            throw new BillingProblem(422, 'A valid decision and a reason for rejection are required.');
        }
        $owner = $this->one('SELECT account_id FROM billing_payments WHERE id=?', [$paymentId]);
        if (!$owner) throw new BillingProblem(404, 'Payment not found.');

        $result = $this->transaction(function () use ($adminId, $paymentId, $decision, $reason, $verification, $owner): array {
            $account = $this->lockAccount((int)$owner['account_id']);
            $this->requireActiveUser($adminId, true);
            if ((int)$account['user_id'] === $adminId && $decision === 'approve') {
                throw new BillingProblem(403, 'Administrators cannot approve their own payments.');
            }
            $payment = $this->one('SELECT p.status, p.reference_normalized, p.payment_method_id,
                i.amount_minor, i.currency, i.change_request_id, c.status AS change_status,
                c.expected_account_version, v.billing_interval
                FROM billing_payments p JOIN billing_payment_intents i ON i.id=p.intent_id
                JOIN billing_change_requests c ON c.id=i.change_request_id
                JOIN billing_plan_versions v ON v.id=i.plan_version_id
                WHERE p.id=? AND p.account_id=? FOR UPDATE', [$paymentId, $account['id']]);
            if (!$payment || $payment['status'] !== 'pending') {
                throw new BillingProblem(409, 'Payment is no longer pending.');
            }
            if ($decision === 'approve' && $payment['billing_interval'] !== 'monthly') throw self::monthlyOnly();
            $status = $decision === 'approve' ? 'approved' : 'rejected';
            $updated = $this->execute("UPDATE billing_payments SET status=?, reviewer_user_id=?,
                decided_at=UTC_TIMESTAMP(6), decision_reason=? WHERE id=? AND status='pending'",
                [$status, $adminId, $reason !== '' ? $reason : null, $paymentId]);
            if ($updated->rowCount() !== 1) throw new BillingProblem(409, 'Payment is no longer pending.');

            if ($decision === 'approve') {
                $this->requireActiveUser((int)$account['user_id']);
                $this->requireCurrentChange($account, $payment);
                $this->requireNoScheduledTerm((int)$account['id']);
                $this->verifyTransfer($payment, $verification);
                // Fail closed if the validated proof is missing or was altered.
                $this->proof($paymentId, $adminId, true);
                $active = $this->currentTerm((int)$account['id']);
                $startsAt = $active ? $active['expires_at'] : (new SubscriptionEntitlements($this->db))->now();
                $this->execute('INSERT INTO billing_subscription_terms (account_id,payment_id,starts_at,expires_at)
                    VALUES (?,?,?,TIMESTAMPADD(MONTH,1,?))', [$account['id'], $paymentId, $startsAt, $startsAt]);
                $this->execute("UPDATE billing_change_requests
                    SET status=IF(? > UTC_TIMESTAMP(6),'scheduled','applied'), effective_at=? WHERE id=?",
                    [$startsAt, $startsAt, $payment['change_request_id']]);
                $this->execute('UPDATE billing_accounts SET state_version=state_version+1 WHERE id=?', [$account['id']]);
            } else {
                $this->execute("UPDATE billing_change_requests SET status='rejected' WHERE id=? AND status='pending'",
                    [$payment['change_request_id']]);
            }
            $this->audit((int)$account['id'], $adminId, 'payment_' . $status, (string)$paymentId, ['status' => $status]);
            return ['status' => $status, 'owner' => (int)$account['user_id']];
        });

        if ($result['owner'] > 0) {
            try {
                if (!(new Notification($this->db))->create($result['owner'], 'billing', 'Payment reviewed',
                    'Your payment was ' . $result['status'] . '.', null, 'billing-payment-' . $paymentId)) {
                    throw new RuntimeException('Notification write failed.');
                }
            } catch (Throwable) {
                error_log('EchoTrace billing: post-commit payment notification failed.');
            }
        }
        return ['payment_id' => (string)$paymentId, 'status' => $result['status']];
    }

    private function verifyTransfer(array $payment, array $verification): void
    {
        if (($verification['confirmed'] ?? null) !== true
            || !is_string($verification['reference'] ?? null)
            || self::reference($verification['reference']) !== $payment['reference_normalized']
            || ($verification['amount_minor'] ?? null) !== (string)$payment['amount_minor']
            || ($verification['currency'] ?? null) !== $payment['currency']
            || ($verification['payment_method_id'] ?? null) !== (int)$payment['payment_method_id']) {
            throw new BillingProblem(422, 'Confirm receipt against the payment account using its reference, amount, currency and method.');
        }
    }

    public function cancel(int $actor, ?int $accountId = null, string $reason = ''): array
    {
        $admin = $accountId !== null;
        if ($admin && (trim($reason) === '' || mb_strlen($reason) > 500)) {
            throw new BillingProblem(422, 'An administrator cancellation requires a reason.');
        }
        return $this->transaction(function () use ($actor, $accountId, $admin, $reason): array {
            $id = $accountId ?? (new SubscriptionEntitlements($this->db))->account($actor);
            if ($id === null) throw new BillingProblem(409, 'There is no paid subscription to cancel.');
            $account = $this->lockAccount($id);
            $this->requireActiveUser($actor, $admin);
            if (!$admin && (int)$account['user_id'] !== $actor) throw new BillingProblem(404, 'Billing account not found.');
            $active = $this->currentTerm($id);
            if (!$active) throw new BillingProblem(409, 'There is no paid subscription to cancel.');
            $this->requireNoPendingPayment($id);
            $this->requireNoScheduledTerm($id);
            $this->execute("INSERT INTO billing_change_requests
                (account_id,request_type,status,expected_account_version,effective_at)
                VALUES (?,'cancel','scheduled',?,?)", [$id, $account['state_version'], $active['expires_at']]);
            $changeId = $this->db->lastInsertId();
            $this->execute('UPDATE billing_accounts SET state_version=state_version+1 WHERE id=?', [$id]);
            $this->audit($id, $actor, 'cancellation_scheduled', $changeId,
                ['effective_at' => $active['expires_at'], 'reason' => $admin ? $reason : null], 'subscription');
            return ['change_id' => $changeId, 'status' => 'scheduled', 'effective_at' => $active['expires_at']];
        });
    }

    public function overview(int $before): array
    {
        if (!$this->hasBillingSchema()) {
            return [
                'enabled' => false,
                'catalog_management_enabled' => false,
                'subscribers' => [],
                'subscriber_count' => 0,
                'next_before' => null,
                'plans' => [],
                'versions' => [],
                'payment_counts' => [],
                'revenue' => [],
                'revenue_totals' => [],
            ];
        }
        $accounts = $this->execute('SELECT a.id AS account_id,a.user_id,
            (SELECT MAX(t.expires_at) FROM billing_subscription_terms t WHERE t.account_id=a.id) AS last_paid_expiry,
            (SELECT MIN(c.effective_at) FROM billing_change_requests c WHERE c.account_id=a.id AND c.request_type=\'cancel\'
                AND c.status IN (\'scheduled\',\'applied\') AND c.effective_at>UTC_TIMESTAMP(6)) AS cancel_at,
            EXISTS (SELECT 1 FROM billing_payments b WHERE b.account_id=a.id AND b.status=\'pending\') AS payment_pending
            FROM billing_accounts a ' . ($before ? 'WHERE a.id<? ' : '') . 'ORDER BY a.id DESC LIMIT 25',
            $before ? [$before] : [])->fetchAll();
        $entitlements = new SubscriptionEntitlements($this->db);
        $now = $entitlements->now();
        $fields = array_flip(['code','display_name','starts_at','expires_at']);
        foreach ($accounts as &$account) {
            $state = $entitlements->resolve((int)$account['account_id'], $now);
            $account['current'] = array_intersect_key($state['current'], $fields);
            $account['scheduled'] = $state['scheduled'] === null ? null : array_intersect_key($state['scheduled'], $fields);
            $account['can_cancel'] = $state['current']['code'] !== 'free' && $state['scheduled'] === null
                && !$account['cancel_at'] && !(int)$account['payment_pending'];
        }
        unset($account);
        return [
            'enabled' => echotrace_env('ECHOTRACE_BILLING_ENABLED', '0') === '1',
            'catalog_management_enabled' => true,
            'subscribers' => $accounts,
            'subscriber_count' => (int)$this->db->query('SELECT COUNT(*) FROM billing_accounts')->fetchColumn(),
            'next_before' => count($accounts) === 25 ? (string)end($accounts)['account_id'] : null,
            'plans' => $this->db->query('SELECT id AS plan_id,code,display_name,is_available FROM billing_plans ORDER BY id')->fetchAll(),
            'versions' => $this->db->query('SELECT v.id AS plan_version_id,v.plan_id,v.billing_interval,v.version_no,
                v.price_minor,v.currency,v.scan_limit,v.quota_window,v.entitlements_json,v.is_available
                FROM billing_plan_versions v WHERE NOT EXISTS
                (SELECT 1 FROM billing_plan_versions n WHERE n.plan_id=v.plan_id AND n.billing_interval=v.billing_interval
                AND n.version_no>v.version_no) ORDER BY v.plan_id,v.billing_interval')->fetchAll(),
            'payment_counts' => $this->db->query('SELECT status,COUNT(*) AS total FROM billing_payments GROUP BY status')->fetchAll(),
            'revenue' => $this->db->query("SELECT i.currency,DATE_FORMAT(p.decided_at,'%Y-%m') AS period,
                SUM(i.amount_minor) AS total_minor,COUNT(*) AS total_payments
                FROM billing_payments p JOIN billing_payment_intents i ON i.id=p.intent_id
                WHERE p.status='approved' AND p.decided_at IS NOT NULL
                GROUP BY i.currency,period ORDER BY period DESC,i.currency LIMIT 60")->fetchAll(),
            'revenue_totals' => $this->db->query("SELECT i.currency,SUM(i.amount_minor) AS total_minor,COUNT(*) AS total_payments
                FROM billing_payments p JOIN billing_payment_intents i ON i.id=p.intent_id
                WHERE p.status='approved' AND p.decided_at IS NOT NULL GROUP BY i.currency ORDER BY i.currency")->fetchAll()
        ];
    }

    public function savePlan(int $adminId, array $data): array
    {
        if (!$this->hasBillingSchema()) {
            throw new BillingProblem(503, 'Billing catalog is unavailable until its schema is installed.');
        }
        $action = $data['action'] ?? null;
        if (!in_array($action, ['create','edit','publish','retire'], true)) {
            throw new BillingProblem(422, 'Supply a valid plan action.');
        }
        $identifier = $data['plan_id'] ?? null;
        $target = (is_int($identifier) || is_string($identifier))
            ? filter_var($identifier, FILTER_VALIDATE_INT, ['options' => ['min_range' => 1]]) : false;
        $name = is_string($data['display_name'] ?? null) ? trim($data['display_name']) : '';
        if (in_array($action, ['create','edit'], true)
            && ($name === '' || mb_strlen($name) > 100 || !is_bool($data['available'] ?? null))) {
            throw new BillingProblem(422, 'Supply a plan name and its availability.');
        }
        return $this->transaction(function () use ($adminId, $data, $action, $target, $name): array {
            $this->requireActiveUser($adminId, true);
            if ($action === 'create') {
                $code = $data['code'] ?? null;
                if (!is_string($code) || !preg_match('/\A[a-z][a-z0-9_]{1,39}\z/', $code) || $code === 'free') {
                    throw new BillingProblem(422, 'Supply a unique paid plan code using lowercase letters, digits and underscores.');
                }
                try {
                    $this->execute('INSERT INTO billing_plans (code,display_name,is_available) VALUES (?,?,?)',
                        [$code, $name, (int)$data['available']]);
                } catch (PDOException $error) {
                    if ((int)($error->errorInfo[1] ?? 0) === 1062) throw new BillingProblem(409, 'Plan code already exists.');
                    throw $error;
                }
                $id = $this->db->lastInsertId();
                $details = ['code' => $code, 'display_name' => $name, 'available' => $data['available']];
            } else {
                if (!$target) throw new BillingProblem(422, 'Supply a valid plan.');
                $plan = $this->one('SELECT id,code FROM billing_plans WHERE id=? FOR UPDATE', [$target]);
                if (!$plan) throw new BillingProblem(404, 'Plan not found.');
                $id = (string)$target;
                if ($action === 'edit') {
                    if ($plan['code'] === 'free' && $data['available'] !== true) {
                        throw new BillingProblem(409, 'The Free plan must remain available for quota resolution.');
                    }
                    $this->execute('UPDATE billing_plans SET display_name=?, is_available=? WHERE id=?',
                        [$name, (int)$data['available'], $id]);
                    $details = ['display_name' => $name, 'available' => $data['available']];
                } else {
                    $details = $this->savePlanVersion($plan, $data, $action === 'retire');
                }
            }
            $this->audit(null, $adminId, 'plan_' . $action, (string)$id, $details, 'plan');
            return ['plan_id' => (string)$id];
        });
    }

    private function savePlanVersion(array $plan, array $data, bool $retire): array
    {
        $interval = $data['billing_interval'] ?? null;
        if ($interval === 'yearly') throw self::monthlyOnly();
        if ($interval !== 'monthly') throw new BillingProblem(422, 'Supply a billing period.');
        $values = [$plan['id'], $interval];
        if ($retire) {
            if ($plan['code'] === 'free') {
                throw new BillingProblem(409, 'The active Free quota version cannot be retired. Publish a replacement monthly Free quota instead.');
            }
            $this->execute('UPDATE billing_plan_versions SET is_available=0 WHERE plan_id=? AND billing_interval=?', $values);
            return ['billing_interval' => $interval];
        }
        $free = $plan['code'] === 'free';
        $price = $data['price_minor'] ?? null;
        $limit = $data['scan_limit'] ?? null;
        $window = $data['quota_window'] ?? null;
        $features = $data['features'] ?? null;
        $monthlyPriceOutOfRange = is_int($price) && !$free && $interval === 'monthly'
            && ($price < self::MIN_PAID_PRICE_MINOR || $price > self::MAX_PAID_PRICE_MINOR);
        if (!is_int($price) || ($free ? $price !== 0 : $price < 1 || $monthlyPriceOutOfRange)
            || !is_int($limit) || $limit < 0 || $limit > 4294967295 || !in_array($window, ['monthly','term'], true)
            || ($free && ($interval !== 'monthly' || $window !== 'monthly'))
            || !is_array($features) || !array_is_list($features)
            || count($features) > count(SubscriptionEntitlements::FEATURE_KEYS)
            || ($free && $features !== [])) {
            throw new BillingProblem(422, 'Supply an approved PHP price, period, scan allowance and feature policy.');
        }
        foreach ($features as $feature) {
            if (!in_array($feature, SubscriptionEntitlements::FEATURE_KEYS, true)) {
                throw new BillingProblem(422, 'Unknown subscription feature.');
            }
        }
        $version = $this->one('SELECT version_no FROM billing_plan_versions WHERE plan_id=? AND billing_interval=?
            ORDER BY version_no DESC LIMIT 1 FOR UPDATE', $values);
        $this->execute('UPDATE billing_plan_versions SET is_available=0 WHERE plan_id=? AND billing_interval=?', $values);
        $this->execute("INSERT INTO billing_plan_versions
            (plan_id,billing_interval,version_no,price_minor,currency,scan_limit,quota_window,entitlements_json,is_available)
            VALUES (?,?,?,?,'PHP',?,?,?,1)", [...$values, (int)($version['version_no'] ?? 0) + 1, $price, $limit, $window,
                json_encode((object)array_fill_keys($features, true), JSON_THROW_ON_ERROR)]);
        return ['billing_interval' => $interval, 'plan_version_id' => $this->db->lastInsertId(),
            'price_minor' => $price, 'scan_limit' => $limit, 'quota_window' => $window, 'features' => $features];
    }

    public function subscription(int $userId): array
    {
        return (new SubscriptionEntitlements($this->db))->subscription($userId);
    }

    public function payments(int $userId, bool $admin, int $before, string $status = 'pending'): array
    {
        if ($admin && !in_array($status, ['all','pending','approved','rejected'], true)) {
            throw new BillingProblem(422, 'Unknown payment status.');
        }
        if (!$this->hasBillingSchema()) return [];
        $sql = "SELECT p.id AS payment_id, p.status, p.created_at, p.decided_at, p.reference_normalized,
            p.decision_reason, i.amount_minor, i.currency, m.display_name AS payment_method,
            pl.display_name AS plan_name, v.billing_interval,
            EXISTS (SELECT 1 FROM billing_payment_proofs f WHERE f.payment_id=p.id AND f.validation_status='validated') AS has_proof";
        if ($admin) $sql .= ', a.user_id, p.payment_method_id, m.instructions, p.reviewer_user_id';
        $sql .= ' FROM billing_payments p JOIN billing_accounts a ON a.id=p.account_id
            JOIN billing_payment_intents i ON i.id=p.intent_id JOIN billing_payment_methods m ON m.id=p.payment_method_id
            JOIN billing_plan_versions v ON v.id=i.plan_version_id JOIN billing_plans pl ON pl.id=v.plan_id';
        $sql .= $admin ? ($status === 'all' ? ' WHERE 1=1' : ' WHERE p.status=?') : ' WHERE a.user_id=?';
        $params = $admin ? ($status === 'all' ? [] : [$status]) : [$userId];
        if ($before > 0) {
            $sql .= ' AND p.id<?';
            $params[] = $before;
        }
        return $this->execute($sql . ' ORDER BY p.id DESC LIMIT 50', $params)->fetchAll();
    }

    /** @return array{bytes:string,mime:string} */
    public function proof(int $paymentId, int $userId, bool $admin): array
    {
        $sql = "SELECT f.object_key,f.sha256,f.mime_type,f.size_bytes FROM billing_payment_proofs f
            JOIN billing_payments p ON p.id=f.payment_id JOIN billing_accounts a ON a.id=p.account_id
            WHERE p.id=? AND f.validation_status='validated'";
        $row = $this->one($sql . ($admin ? '' : ' AND a.user_id=?') . ' ORDER BY f.proof_version DESC LIMIT 1',
            $admin ? [$paymentId] : [$paymentId, $userId]);
        if (!$row || !in_array($row['mime_type'], ['image/png','image/jpeg'], true)) {
            throw new BillingProblem(404, 'Payment proof not found.');
        }
        return ['mime' => $row['mime_type'],
            'bytes' => $this->proofStore()->read($row['object_key'], $row['sha256'], (int)$row['size_bytes'])];
    }

    private function currentTerm(int $accountId): array|false
    {
        $entitlements = new SubscriptionEntitlements($this->db);
        $current = $entitlements->resolve($accountId, $entitlements->now())['current'];
        return $current['code'] === 'free' ? false : $current;
    }

    private function requireNoScheduledTerm(int $accountId): void
    {
        $entitlements = new SubscriptionEntitlements($this->db);
        $now = $entitlements->now();
        if ($entitlements->resolve($accountId, $now)['scheduled'] !== null
            || $this->one("SELECT id FROM billing_change_requests WHERE account_id=? AND request_type='cancel'
                AND status IN ('scheduled','applied') AND effective_at>? LIMIT 1", [$accountId, $now])) {
            throw new BillingProblem(409, 'A subscription change is already scheduled.');
        }
    }

    private function requireNoPendingPayment(int $accountId): void
    {
        if ($this->one("SELECT id FROM billing_payments WHERE account_id=? AND status='pending' LIMIT 1", [$accountId])) {
            throw new BillingProblem(409, 'A payment is already pending review.');
        }
    }

    private function requireActiveUser(int $userId, bool $admin = false): void
    {
        $user = $this->one('SELECT role,status FROM users WHERE id=? FOR SHARE', [$userId]);
        if (!$user || $user['status'] !== 'active' || ($admin && $user['role'] !== 'admin')) {
            throw new BillingProblem(403, 'This billing operation is unavailable for the account.');
        }
    }

    private function requireCurrentChange(array $account, array $change): void
    {
        if ($change['change_status'] !== 'pending' || (string)$change['expected_account_version'] !== (string)$account['state_version']) {
            throw new BillingProblem(409, 'The subscription has changed. Reconcile the payment before proceeding.');
        }
    }

    private function lockAccount(int $accountId): array
    {
        $account = $this->one('SELECT id,user_id,state_version FROM billing_accounts WHERE id=? FOR UPDATE', [$accountId]);
        if (!$account) throw new BillingProblem(404, 'Billing account not found.');
        return $account;
    }

    private static function reference(string $value): string
    {
        $normalized = strtoupper(trim($value));
        if (!preg_match('/\A[A-Z0-9][A-Z0-9-]{4,127}\z/', $normalized)) {
            throw new BillingProblem(422, 'Supply a valid provider transaction reference.');
        }
        return $normalized;
    }

    private function proofStore(): BillingProofStore
    {
        return new BillingProofStore((string)echotrace_env('ECHOTRACE_BILLING_PROOF_DIR', ''));
    }

    private function audit(?int $accountId, int $actor, string $event, string $entity, array $details, string $entityType = 'payment'): void
    {
        $this->execute("INSERT INTO billing_audit_events
            (account_id, actor_user_id, event_type, entity_type, entity_id, details_json)
            VALUES (?,?,?,?,?,?)", [$accountId, $actor, $event, $entityType, $entity, json_encode($details, JSON_THROW_ON_ERROR)]);
    }

    private function execute(string $sql, array $params): PDOStatement
    {
        $statement = $this->db->prepare($sql);
        $statement->execute($params);
        return $statement;
    }

    private function one(string $sql, array $params): array|false
    {
        return $this->execute($sql, $params)->fetch(PDO::FETCH_ASSOC);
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

    private static function monthlyOnly(): BillingProblem
    {
        return new BillingProblem(422, 'This plan is unavailable. Initial RC v8 supports monthly subscriptions only; yearly subscriptions are deferred.');
    }
}
