<?php
// backend/middleware/AuthMiddleware.php
require_once __DIR__ . '/JWT.php';

class AuthMiddleware
{
    private static ?PDO $db = null;
    private static array $allowedCookieOrigins = [];

    public static function setDatabase(PDO $db): void
    {
        self::$db = $db;
    }

    public static function setAllowedCookieOrigins(array $origins): void
    {
        self::$allowedCookieOrigins = $origins;
    }

    public static function hasTrustedCookieOrigin(): bool
    {
        $origin = $_SERVER['HTTP_ORIGIN'] ?? '';
        return $origin !== '' && $origin !== 'null' && $origin !== '*'
            && in_array($origin, self::$allowedCookieOrigins, true);
    }

    private static function allowsCookieRequest(): bool
    {
        return in_array($_SERVER['REQUEST_METHOD'] ?? '', ['GET', 'HEAD', 'OPTIONS'], true)
            || self::hasTrustedCookieOrigin();
    }

    /** @return array{string, bool} Token and whether it came from the session cookie. */
    private static function requestCredentials(): array
    {
        $authHeader = '';
        $headers = function_exists('getallheaders') ? getallheaders() : (function_exists('apache_request_headers') ? apache_request_headers() : []);

        foreach ($headers as $key => $val) {
            if (strcasecmp($key, 'Authorization') === 0) {
                $authHeader = trim($val);
                break;
            }
        }

        if (empty($authHeader) && !empty($_SERVER['HTTP_AUTHORIZATION'])) {
            $authHeader = trim($_SERVER['HTTP_AUTHORIZATION']);
        }

        if (empty($authHeader) && !empty($_SERVER['REDIRECT_HTTP_AUTHORIZATION'])) {
            $authHeader = trim($_SERVER['REDIRECT_HTTP_AUTHORIZATION']);
        }

        if ($authHeader !== '') {
            return [preg_match('/\ABearer[ \t]+(\S+)\z/i', $authHeader, $matches) ? $matches[1] : '', false];
        }

        $cookie = $_COOKIE['echotrace_token'] ?? null;
        $token = is_string($cookie) ? trim($cookie) : '';
        return [$token, $token !== ''];
    }

    public static function authenticate(): array|false
    {
        [$token, $fromCookie] = self::requestCredentials();
        if ($fromCookie && !self::allowsCookieRequest()) {
            return false;
        }
        return self::authenticateToken($token);
    }

    private static function authenticateToken(string $token): array|false
    {
        if ($token !== '') {
            try {
                $decoded = JWT::validate($token);
                if ($decoded) {
                    $userId = filter_var($decoded['id'] ?? null, FILTER_VALIDATE_INT, ['options' => ['min_range' => 1]]);
                    if ($userId === false) {
                        return false;
                    }
                    if (self::$db instanceof PDO) {
                        $stmt = self::$db->prepare('SELECT id, username, role, status FROM users WHERE id = :id LIMIT 1');
                        $stmt->bindValue(':id', $userId, PDO::PARAM_INT);
                        $stmt->execute();
                        $user = $stmt->fetch(PDO::FETCH_ASSOC);
                        if (!$user || ($user['status'] ?? 'blocked') !== 'active') {
                            return false;
                        }
                        return $user;
                    }
                    return $decoded; // Legacy callers may validate without a database handle.
                }
            } catch (RuntimeException $e) {
                error_log('EchoTrace JWT generation/validation error: ' . $e->getMessage());
            }
        }

        // Return false if unauthenticated
        return false;
    }

    public static function demandAuth()
    {
        [$token, $fromCookie] = self::requestCredentials();
        if ($fromCookie && !self::allowsCookieRequest()) {
            http_response_code(403);
            header('Content-Type: application/json');
            echo json_encode(['success' => false, 'error_code' => 'cookie_origin_forbidden', 'error' => 'A trusted Origin is required for cookie-authenticated writes.']);
            exit;
        }
        $user = self::authenticateToken($token);
        if (!$user) {
            http_response_code(401);
            header('Content-Type: application/json');
            echo json_encode(["success" => false, "error_code" => "unauthorized", "error" => "Unauthorized access. Please login."]);
            exit;
        }
        return $user;
    }

    public static function demandAdmin()
    {
        $user = self::demandAuth();
        if ($user['role'] !== 'admin') {
            http_response_code(403);
            header('Content-Type: application/json');
            echo json_encode(["success" => false, "error" => "Forbidden. Administrator role required."]);
            exit;
        }
        return $user;
    }
}
