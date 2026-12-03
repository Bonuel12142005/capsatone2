<?php
declare(strict_types=1);

/** ID-independent, website-callback OAuth bridge for Chrome extension sign-in. */
final class GoogleExtensionWebOAuthService
{
    private static $cookieWriterForTests = null;
    public const PRODUCTION_ORIGIN = 'https://echotrace.website';
    public const CALLBACK_PATH = '/backend/api/index.php';
    public const CALLBACK_ROUTE = 'auth/google-extension-callback';
    public const BRIDGE_PATH = '/google-extension-auth.html';
    private const COOKIE_NAME_PREFIX = 'echotrace_google_oauth_txn_';
    private const FLOW_TTL_SECONDS = 300;
    private const HANDOFF_TTL_SECONDS = 90;

    private PDO $db;

    public function __construct(PDO $db)
    {
        $this->db = $db;
    }

    public static function setCookieWriterForTests(?callable $writer): void
    {
        self::$cookieWriterForTests = $writer;
    }

    public static function enabled(): bool
    {
        return echotrace_env('GOOGLE_EXTENSION_WEB_FLOW_ENABLED', '0') === '1'
            && self::configurationReady();
    }

    public static function configurationReady(): bool
    {
        $clientId = trim((string)echotrace_env('GOOGLE_CLIENT_ID', ''));
        $secret = trim((string)echotrace_env('GOOGLE_CLIENT_SECRET', ''));
        $keyText = trim((string)echotrace_env('ECHOTRACE_GOOGLE_OAUTH_ENCRYPTION_KEY', ''));
        $key = base64_decode($keyText, true);
        return self::configuredOrigin() !== false
            && preg_match('/^[0-9]+-[A-Za-z0-9_-]+\.apps\.googleusercontent\.com$/', $clientId) === 1
            && $secret !== ''
            && is_string($key) && strlen($key) === 32 && base64_encode($key) === $keyText;
    }

    /** One exact HTTPS origin per environment; absent configuration stays production-safe. */
    public static function configuredOrigin(): string|false
    {
        $origin = (string)echotrace_env('ECHOTRACE_GOOGLE_EXTENSION_OAUTH_ORIGIN', self::PRODUCTION_ORIGIN);
        if ($origin === '' || preg_match('/\Ahttps:\/\/[a-z0-9.-]+\z/D', $origin) !== 1) return false;
        $parts = parse_url($origin);
        if (!is_array($parts) || strtolower((string)($parts['scheme'] ?? '')) !== 'https'
            || empty($parts['host']) || isset($parts['user']) || isset($parts['pass']) || isset($parts['port'])
            || isset($parts['path']) || isset($parts['query']) || isset($parts['fragment'])) return false;
        $host = strtolower((string)$parts['host']);
        if ($host !== ($parts['host'] ?? '') || filter_var($host, FILTER_VALIDATE_IP)
            || filter_var($host, FILTER_VALIDATE_DOMAIN, FILTER_FLAG_HOSTNAME) === false
            || preg_match('/\A(?=.{1,253}\z)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\z/D', $host) !== 1) return false;
        return $origin;
    }

    public static function callbackUri(): string|false
    {
        $origin = self::configuredOrigin();
        return $origin === false ? false : $origin . self::CALLBACK_PATH . '?route=' . self::CALLBACK_ROUTE;
    }

    public static function bridgeUri(): string|false
    {
        $origin = self::configuredOrigin();
        return $origin === false ? false : $origin . self::BRIDGE_PATH;
    }

    public function start(array $data, array $server): array
    {
        if (!self::enabled()) {
            return self::error('Google extension web sign-in is unavailable.', 503)
                + ['error_code' => 'google_extension_unavailable'];
        }
        $origin = self::configuredOrigin();
        $callbackUri = self::callbackUri();
        if ($origin === false || $callbackUri === false || ($server['HTTP_ORIGIN'] ?? '') !== $origin) {
            return self::error('Invalid sign-in origin.', 403)
                + ['error_code' => 'google_extension_origin_mismatch'];
        }

        $flowId = (string)($data['flow_id'] ?? '');
        $proofHash = (string)($data['proof_hash'] ?? '');
        $extensionId = strtolower((string)($data['extension_id'] ?? ''));
        if (!self::isRandomToken($flowId) || !self::isRandomToken($proofHash)
            || preg_match('/^[a-p]{32}$/', $extensionId) !== 1) {
            return self::error('Invalid sign-in transaction.', 400);
        }

        try {
            $this->cleanupExpired();
            $state = self::randomToken();
            $nonce = self::randomToken();
            $verifier = self::randomToken();
            $browserBinding = self::randomToken();
            $cookieName = self::browserCookieName($state);
            $challenge = self::base64Url(hash('sha256', $verifier, true));
            $ciphertext = $this->encryptVerifier($verifier);

            $stmt = $this->db->prepare(
                'INSERT INTO google_extension_oauth_transactions
                 (flow_id, extension_id, state_hash, nonce, pkce_verifier_ciphertext, browser_binding_hash,
                  proof_hash, status, expires_at, created_at)
                 VALUES (:flow_id, :extension_id, :state_hash, :nonce, :verifier, :browser_hash,
                         :proof_hash, \'pending\', :expires_at, :created_at)'
            );
            $stmt->execute([
                ':flow_id' => $flowId,
                ':extension_id' => $extensionId,
                ':state_hash' => hash('sha256', $state),
                ':nonce' => $nonce,
                ':verifier' => $ciphertext,
                ':browser_hash' => hash('sha256', $browserBinding),
                ':proof_hash' => $proofHash,
                ':expires_at' => gmdate('Y-m-d H:i:s', time() + self::FLOW_TTL_SECONDS),
                ':created_at' => gmdate('Y-m-d H:i:s'),
            ]);

            $cookieOptions = [
                'expires' => time() + self::FLOW_TTL_SECONDS,
                'path' => '/backend/api/index.php',
                'secure' => true,
                'httponly' => true,
                'samesite' => 'None',
            ];
            if (is_callable(self::$cookieWriterForTests)) {
                (self::$cookieWriterForTests)($cookieName, $browserBinding, $cookieOptions);
            } else {
                setcookie($cookieName, $browserBinding, $cookieOptions);
            }

            $query = http_build_query([
                'client_id' => trim((string)echotrace_env('GOOGLE_CLIENT_ID', '')),
                'redirect_uri' => $callbackUri,
                'response_type' => 'code',
                'response_mode' => 'form_post',
                'scope' => 'openid email profile',
                'state' => $state,
                'nonce' => $nonce,
                'code_challenge' => $challenge,
                'code_challenge_method' => 'S256',
                'prompt' => 'select_account',
            ]);
            return ['success' => true, 'authorization_url' => 'https://accounts.google.com/o/oauth2/v2/auth?' . $query];
        } catch (Throwable $e) {
            error_log('EchoTrace Google extension OAuth: transaction start failed (' . get_class($e) . ').');
            return self::error('Google sign-in could not be started. Please try again.', 503);
        }
    }

    /** Returns a fixed bridge redirect; sensitive values are carried only in a fragment. */
    public function callback(array $data, array $cookies): array
    {
        if (!self::enabled()) return self::error('Google extension web sign-in is not enabled.', 503);
        $state = (string)($data['state'] ?? '');
        if (!self::isRandomToken($state)) {
            return self::error('Google sign-in transaction is invalid or expired.', 400);
        }
        $cookieName = self::browserCookieName($state);
        $binding = (string)($cookies[$cookieName] ?? '');
        if (!self::isRandomToken($binding)) {
            return self::error('Google sign-in transaction is invalid or expired.', 400);
        }

        $transaction = $this->claimCallback($state, $binding);
        if ($transaction === false) return self::error('Google sign-in transaction is invalid or expired.', 400);

        $this->clearBrowserCookie($state);
        $flowId = (string)$transaction['flow_id'];
        $extensionId = (string)$transaction['extension_id'];
        if (!empty($data['error'])) {
            $this->markStatus((int)$transaction['id'], 'cancelled');
            return ['success' => true, 'redirect' => self::bridgeRedirect($extensionId, $flowId, ['status' => 'cancelled'])];
        }

        try {
            $verifier = $this->decryptVerifier((string)$transaction['pkce_verifier_ciphertext']);
            $code = (string)($data['code'] ?? '');
            if ($code === '' || !GoogleAuthService::isValidPkceVerifier($verifier)) {
                throw new RuntimeException('callback_invalid');
            }
            $exchange = GoogleAuthService::exchangeWebAuthorizationCode(
                $code,
                (string)self::callbackUri(),
                $verifier,
                (string)$transaction['nonce']
            );
            if ($exchange === false) throw new RuntimeException('identity_rejected');

            $auth = new AuthController($this->db);
            $resolved = $auth->resolveGoogleExtensionIdentity($exchange['claims']);
            if (empty($resolved['success'])) {
                $this->markStatus((int)$transaction['id'], 'failed');
                return ['success' => true, 'redirect' => self::bridgeRedirect($extensionId, $flowId, ['status' => 'failed'])];
            }

            $handoff = self::randomToken();
            $stmt = $this->db->prepare(
                'UPDATE google_extension_oauth_transactions
                 SET user_id = :user_id, handoff_hash = :handoff_hash, status = \'ready\',
                     handoff_expires_at = :handoff_expires_at,
                     pkce_verifier_ciphertext = NULL
                 WHERE id = :id AND status = \'processing\''
            );
            $stmt->execute([
                ':user_id' => (int)$resolved['user_id'],
                ':handoff_hash' => hash('sha256', $handoff),
                ':id' => (int)$transaction['id'],
                ':handoff_expires_at' => gmdate('Y-m-d H:i:s', time() + self::HANDOFF_TTL_SECONDS),
            ]);
            if ($stmt->rowCount() !== 1) throw new RuntimeException('transaction_lost');

            return ['success' => true, 'redirect' => self::bridgeRedirect($extensionId, $flowId, ['status' => 'handoff', 'code' => $handoff])];
        } catch (Throwable $e) {
            $this->markStatus((int)$transaction['id'], 'failed');
            error_log('EchoTrace Google extension OAuth: callback processing failed (' . get_class($e) . ').');
            return ['success' => true, 'redirect' => self::bridgeRedirect($extensionId, $flowId, ['status' => 'failed'])];
        }
    }

    public function redeem(array $data): array
    {
        if (!self::enabled()) return self::error('Google extension web sign-in is not enabled.', 503);
        $flowId = (string)($data['flow_id'] ?? '');
        $code = (string)($data['handoff_code'] ?? '');
        $proof = (string)($data['proof'] ?? '');
        if (!self::isRandomToken($flowId) || !self::isRandomToken($code) || !self::isRandomToken($proof)) {
            return self::error('Sign-in handoff is invalid or expired.', 400);
        }

        try {
            $this->db->beginTransaction();
            $stmt = $this->db->prepare(
                'SELECT id, user_id FROM google_extension_oauth_transactions
                 WHERE flow_id = :flow_id AND handoff_hash = :handoff_hash AND proof_hash = :proof_hash
                   AND status = \'ready\' AND handoff_expires_at > :now' . $this->forUpdateClause()
            );
            $stmt->execute([
                ':flow_id' => $flowId,
                ':handoff_hash' => hash('sha256', $code),
                ':proof_hash' => self::base64Url(hash('sha256', $proof, true)),
                ':now' => gmdate('Y-m-d H:i:s'),
            ]);
            $row = $stmt->fetch(PDO::FETCH_ASSOC);
            if (!$row || (int)$row['user_id'] < 1) {
                $this->db->rollBack();
                return self::error('Sign-in handoff is invalid or expired.', 400);
            }
            $consume = $this->db->prepare(
                'UPDATE google_extension_oauth_transactions SET status = \'consumed\', consumed_at = :consumed_at
                 WHERE id = :id AND status = \'ready\''
            );
            $consume->execute([':consumed_at' => gmdate('Y-m-d H:i:s'), ':id' => (int)$row['id']]);
            if ($consume->rowCount() !== 1) {
                $this->db->rollBack();
                return self::error('Sign-in handoff is invalid or expired.', 400);
            }
            $this->db->commit();
            return (new AuthController($this->db))->completeGoogleExtensionLogin((int)$row['user_id']);
        } catch (Throwable $e) {
            if ($this->db->inTransaction()) $this->db->rollBack();
            error_log('EchoTrace Google extension OAuth: handoff redemption failed (' . get_class($e) . ').');
            return self::error('Google sign-in could not be completed. Please try again.', 503);
        }
    }

    private function claimCallback(string $state, string $binding): array|false
    {
        try {
            $this->db->beginTransaction();
            $stmt = $this->db->prepare(
                'SELECT * FROM google_extension_oauth_transactions
                 WHERE state_hash = :state_hash AND browser_binding_hash = :browser_hash
                   AND status = \'pending\' AND expires_at > :now' . $this->forUpdateClause()
            );
            $stmt->execute([':state_hash' => hash('sha256', $state), ':browser_hash' => hash('sha256', $binding), ':now' => gmdate('Y-m-d H:i:s')]);
            $row = $stmt->fetch(PDO::FETCH_ASSOC);
            if (!$row) {
                $this->db->rollBack();
                return false;
            }
            $update = $this->db->prepare('UPDATE google_extension_oauth_transactions SET status = \'processing\' WHERE id = :id AND status = \'pending\'');
            $update->execute([':id' => (int)$row['id']]);
            if ($update->rowCount() !== 1) {
                $this->db->rollBack();
                return false;
            }
            $this->db->commit();
            return $row;
        } catch (Throwable $e) {
            if ($this->db->inTransaction()) $this->db->rollBack();
            error_log('EchoTrace Google extension OAuth: callback transaction claim failed (' . get_class($e) . ').');
            return false;
        }
    }

    private function markStatus(int $id, string $status): void
    {
        if (!in_array($status, ['cancelled', 'failed'], true)) return;
        $stmt = $this->db->prepare('UPDATE google_extension_oauth_transactions SET status = :status, pkce_verifier_ciphertext = NULL WHERE id = :id AND status = \'processing\'');
        $stmt->execute([':status' => $status, ':id' => $id]);
    }

    private function cleanupExpired(): void
    {
        $stmt = $this->db->prepare("DELETE FROM google_extension_oauth_transactions WHERE expires_at < :cutoff OR (status IN ('consumed','cancelled','failed') AND created_at < :cutoff)");
        $stmt->execute([':cutoff' => gmdate('Y-m-d H:i:s', time() - 86400)]);
    }

    private function encryptVerifier(string $verifier): string
    {
        $key = $this->encryptionKey();
        $iv = random_bytes(12);
        $tag = '';
        $ciphertext = openssl_encrypt($verifier, 'aes-256-gcm', $key, OPENSSL_RAW_DATA, $iv, $tag, 'echotrace-google-extension-oauth-v1', 16);
        if (!is_string($ciphertext) || strlen($tag) !== 16) throw new RuntimeException('encryption_failed');
        return base64_encode($iv . $tag . $ciphertext);
    }

    private function decryptVerifier(string $value): string
    {
        $packed = base64_decode($value, true);
        if (!is_string($packed) || strlen($packed) < 29) throw new RuntimeException('ciphertext_invalid');
        $plaintext = openssl_decrypt(substr($packed, 28), 'aes-256-gcm', $this->encryptionKey(), OPENSSL_RAW_DATA, substr($packed, 0, 12), substr($packed, 12, 16), 'echotrace-google-extension-oauth-v1');
        if (!is_string($plaintext)) throw new RuntimeException('decryption_failed');
        return $plaintext;
    }

    private function encryptionKey(): string
    {
        $key = base64_decode(trim((string)echotrace_env('ECHOTRACE_GOOGLE_OAUTH_ENCRYPTION_KEY', '')), true);
        if (!is_string($key) || strlen($key) !== 32) throw new RuntimeException('encryption_key_unavailable');
        return $key;
    }

    private function clearBrowserCookie(string $state): void
    {
        $options = [
            'expires' => time() - 3600,
            'path' => '/backend/api/index.php',
            'secure' => true,
            'httponly' => true,
            'samesite' => 'None',
        ];
        $cookieName = self::browserCookieName($state);
        if (is_callable(self::$cookieWriterForTests)) {
            (self::$cookieWriterForTests)($cookieName, '', $options);
        } else {
            setcookie($cookieName, '', $options);
        }
    }

    /** Derive a cookie name per authorization state so overlapping browser flows do not overwrite. */
    private static function browserCookieName(string $state): string
    {
        return self::COOKIE_NAME_PREFIX . hash('sha256', $state);
    }

    private function forUpdateClause(): string
    {
        return $this->db->getAttribute(PDO::ATTR_DRIVER_NAME) === 'mysql' ? ' FOR UPDATE' : '';
    }

    private static function bridgeRedirect(string $extensionId, string $flowId, array $fragment): string
    {
        $fragment['flow_id'] = $flowId;
        $fragment['extension_id'] = $extensionId;
        $bridgeUri = self::bridgeUri();
        if ($bridgeUri === false) throw new RuntimeException('oauth_origin_invalid');
        return $bridgeUri . '#' . http_build_query($fragment, '', '&', PHP_QUERY_RFC3986);
    }

    private static function randomToken(): string
    {
        return self::base64Url(random_bytes(32));
    }

    private static function isRandomToken(string $value): bool
    {
        return strlen($value) === 43 && preg_match('/^[A-Za-z0-9_-]{43}$/', $value) === 1;
    }

    private static function base64Url(string $value): string
    {
        return rtrim(strtr(base64_encode($value), '+/', '-_'), '=');
    }

    private static function error(string $message, int $status): array
    {
        return ['success' => false, 'error' => $message, 'status' => $status];
    }
}
