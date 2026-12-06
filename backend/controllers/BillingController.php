<?php
declare(strict_types=1);

require_once __DIR__ . '/../services/BillingService.php';

final class BillingController
{
    public static function dispatch(PDO $db, string $route, string $method, array $data, array $origins): void
    {
        try {
            $routes = [
                'billing/plans' => 'GET',
                'billing/quote' => 'POST',
                'billing/submit' => 'POST',
                'billing/subscription' => 'GET',
                'billing/cancel' => 'POST',
                'billing/payments' => 'GET',
                'billing/proof' => 'GET',
                'admin/billing/payments' => 'GET',
                'admin/billing/proof' => 'GET',
                'admin/billing/decision' => 'POST',
                'admin/billing/overview' => 'GET',
                'admin/billing/plan' => 'POST',
                'admin/billing/cancel' => 'POST',
            ];
            if (!isset($routes[$route])) throw new BillingProblem(404, 'Billing route not found.');
            if ($routes[$route] !== $method) throw new BillingProblem(405, 'Method not allowed.');
            $admin = str_starts_with($route, 'admin/');
            $user = $admin ? AuthMiddleware::demandAdmin() : AuthMiddleware::demandAuth();
            $userId = (int)$user['id'];
            $enabled = echotrace_env('ECHOTRACE_BILLING_ENABLED', '0') === '1';
            if ($method === 'POST') {
                $origin = (string)($_SERVER['HTTP_ORIGIN'] ?? '');
                // A browser supplies Origin for POST. Cookie-authenticated requests must supply it.
                if (($origin !== '' && !in_array($origin, $origins, true))
                    || ($origin === '' && isset($_COOKIE['echotrace_token']))) {
                    throw new BillingProblem(403, 'Billing request origin is not allowed.');
                }
                // Admins may configure the catalog while customer billing is off. Payment,
                // cancellation and decision routes remain unavailable until explicitly enabled.
                if (!$enabled && $route !== 'admin/billing/plan') {
                    throw new BillingProblem(503, 'Billing operations are currently disabled.');
                }
                if (!RateLimiter::allow($route, (string)$userId, 20, 60)) {
                    throw new BillingProblem(429, 'Too many billing requests. Please retry later.');
                }
            }

            $billing = new BillingService($db);
            if ($route === 'billing/proof' || $route === 'admin/billing/proof') {
                $proof = $billing->proof(self::id($_GET['id'] ?? null), $userId, $admin);
                $extension = $proof['mime'] === 'image/png' ? 'png' : 'jpg';
                header('Content-Type: ' . $proof['mime']);
                header('Content-Disposition: attachment; filename="payment-proof.' . $extension . '"');
                header('Cache-Control: private, no-store');
                header('X-Content-Type-Options: nosniff');
                header('Content-Length: ' . strlen($proof['bytes']));
                echo $proof['bytes'];
                return;
            }

            $result = match ($route) {
                'billing/plans' => $enabled ? $billing->plans() + ['enabled' => true]
                    : ['enabled' => false, 'plans' => [], 'payment_methods' => []],
                'billing/quote' => $billing->quote($userId, self::id($data['plan_version_id'] ?? null),
                    self::id($data['payment_method_id'] ?? null)),
                'billing/submit' => $billing->submit($userId, self::id($data['intent_id'] ?? null),
                    self::id($data['payment_method_id'] ?? null), self::amount($data['amount_minor'] ?? null),
                    self::text($data['currency'] ?? null), self::text($data['reference'] ?? null),
                    is_array($_FILES['proof'] ?? null) ? $_FILES['proof'] : []),
                'billing/subscription' => $billing->subscription($userId),
                'billing/cancel' => $billing->cancel($userId),
                'admin/billing/overview' => $billing->overview(isset($_GET['before']) ? self::id($_GET['before']) : 0),
                'admin/billing/plan' => $billing->savePlan($userId, $data),
                'admin/billing/cancel' => $billing->cancel($userId, self::id($data['account_id'] ?? null),
                    trim(self::text($data['reason'] ?? ''))),
                'billing/payments', 'admin/billing/payments' => ['payments' =>
                    $billing->payments($userId, $admin, isset($_GET['before']) ? self::id($_GET['before']) : 0,
                        $admin ? self::text($_GET['status'] ?? 'pending') : 'all')],
                'admin/billing/decision' => $billing->decision($userId, self::id($data['payment_id'] ?? null),
                    self::text($data['decision'] ?? null), trim(self::text($data['reason'] ?? '')),
                    self::verification($data)),
            };
            if ($route === 'billing/quote' || $route === 'billing/submit') http_response_code(201);
            echo json_encode(['success' => true] + $result, JSON_INVALID_UTF8_SUBSTITUTE | JSON_THROW_ON_ERROR);
        } catch (BillingProblem $error) {
            http_response_code($error->status);
            echo json_encode(['success' => false, 'error' => $error->getMessage()]);
        } catch (Throwable $error) {
            error_log('EchoTrace billing request failed (' . get_class($error) . ').');
            http_response_code(503);
            echo json_encode(['success' => false, 'error' => 'Billing is temporarily unavailable.']);
        }
    }

    private static function verification(array $data): array
    {
        if (($data['decision'] ?? null) !== 'approve') return [];
        return [
            'confirmed' => ($data['verified'] ?? null) === true,
            'reference' => self::text($data['verified_reference'] ?? null),
            'amount_minor' => self::amount($data['verified_amount_minor'] ?? null),
            'currency' => self::text($data['verified_currency'] ?? null),
            'payment_method_id' => self::id($data['verified_payment_method_id'] ?? null),
        ];
    }

    private static function id(mixed $value): int
    {
        $id = (is_int($value) || is_string($value)) ? filter_var($value, FILTER_VALIDATE_INT) : false;
        if ($id === false || $id < 1) throw new BillingProblem(422, 'A valid billing identifier is required.');
        return $id;
    }

    private static function text(mixed $value): string
    {
        if (!is_string($value)) throw new BillingProblem(422, 'A valid billing field is required.');
        return $value;
    }

    private static function amount(mixed $value): string
    {
        $amount = is_int($value) ? (string)$value : self::text($value);
        if (!preg_match('/\A[1-9][0-9]{0,19}\z/', $amount)) {
            throw new BillingProblem(422, 'Supply the quoted amount in minor units.');
        }
        return $amount;
    }
}
