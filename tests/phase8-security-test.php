<?php

declare(strict_types=1);

/** Lightweight regression checks for Phase 8 security controls. */

$root = dirname(__DIR__);
$read = static function (string $relative) use ($root): string {
    $path = $root . DIRECTORY_SEPARATOR . str_replace('/', DIRECTORY_SEPARATOR, $relative);
    $contents = @file_get_contents($path);
    if ($contents === false) {
        throw new RuntimeException("Unable to read {$relative}");
    }
    return $contents;
};

$assert = static function (bool $condition, string $message): void {
    if (!$condition) {
        throw new RuntimeException($message);
    }
};

try {
    $extractor = $read('backend/services/ReviewExtractor.php');
    $assert(str_contains($extractor, 'CURLOPT_SSL_VERIFYPEER => true'), 'TLS peer verification must remain enabled.');
    $assert(str_contains($extractor, 'CURLOPT_SSL_VERIFYHOST => 2'), 'TLS host verification must remain enabled.');
    $assert(str_contains($extractor, 'CURLOPT_FOLLOWLOCATION => false'), 'Redirects must be validated by the application.');
    $assert(str_contains($extractor, 'MAX_RESPONSE_BYTES'), 'Marketplace responses must be bounded.');
    $assert(str_contains($extractor, 'MAX_REDIRECTS'), 'Marketplace redirects must be bounded.');

    $api = $read('backend/api/index.php');
    foreach (['X-Content-Type-Options', 'X-Frame-Options', 'Referrer-Policy', 'AuthMiddleware::setDatabase', 'strlen($raw_input)', 'RateLimiter::allow'] as $control) {
        $assert(str_contains($api, $control), "Missing API security control: {$control}");
    }

    $auth = $read('backend/controllers/AuthController.php');
    $assert(str_contains($auth, '$tokenHash = hash(\'sha256\', $token);'), 'Password reset tokens must be hashed at rest.');
    $assert(!str_contains($auth, "'dev_token'"), 'Password reset responses must not expose reset tokens.');
    $assert(str_contains($auth, '$this->db->beginTransaction();'), 'Password reset updates must be transactional.');

    require_once $root . '/backend/middleware/AuthMiddleware.php';

    // The API supports legacy cookie sessions, with no ambient authority to write.
    $secret = bin2hex(random_bytes(32));
    putenv('ECHOTRACE_JWT_SECRET=' . $secret);
    $db = new PDO('sqlite::memory:', null, null, [PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION]);
    $db->exec("CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT, role TEXT, status TEXT);
        INSERT INTO users VALUES (1,'fixture_user','user','active'), (2,'fixture_admin','admin','active'),
            (3,'fixture_blocked','admin','blocked')");
    AuthMiddleware::setDatabase($db);
    AuthMiddleware::setAllowedCookieOrigins(['https://app.example.test']);
    $token = JWT::generate(['id' => 1, 'role' => 'admin']);
    $adminToken = JWT::generate(['id' => 2, 'role' => 'admin']);
    $asRequest = static function (string $method, mixed $cookie, ?string $origin = null, ?string $authorization = null) {
        $_SERVER = ['REQUEST_METHOD' => $method];
        $_COOKIE = $cookie === null ? [] : ['echotrace_token' => $cookie];
        if ($origin !== null) $_SERVER['HTTP_ORIGIN'] = $origin;
        if ($authorization !== null) $_SERVER['HTTP_AUTHORIZATION'] = $authorization;
        return AuthMiddleware::authenticate();
    };

    $assert(($asRequest('GET', $token)['role'] ?? '') === 'user', 'Cookie reads re-check the current database role.');
    $assert($asRequest('GET', JWT::generate(['id' => 3])) === false, 'Blocked users cannot authenticate with a cookie.');
    $assert($asRequest('GET', ['unexpected']) === false, 'Malformed cookies cannot authenticate.');
    [$head, $body] = explode('.', $token);
    $expired = JWT::base64UrlEncode(json_encode(['id' => 1, 'exp' => time() - 60], JSON_THROW_ON_ERROR));
    $expiredToken = "$head.$expired." . JWT::base64UrlEncode(hash_hmac('sha256', "$head.$expired", $secret, true));
    $assert($asRequest('GET', $expiredToken) === false, 'Expired cookie tokens cannot authenticate.');
    $assert($asRequest('GET', "$head.$body." . JWT::base64UrlEncode(str_repeat(chr(0), 32))) === false,
        'Cookie tokens still require valid signatures.');

    foreach (['POST', 'PUT', 'PATCH', 'DELETE'] as $method) {
        $assert($asRequest($method, $token) === false, "$method must reject cookie authentication without Origin.");
        foreach (['null', 'https://other.example.test', 'https://app.example.test.evil.test'] as $origin) {
            $assert($asRequest($method, $token, $origin) === false, "$method must reject untrusted cookie Origin.");
        }
        $assert(($asRequest($method, $token, 'https://app.example.test')['id'] ?? null) === 1,
            "$method can use SHA-verified cookie authentication from the configured Origin.");
    }
    $assert(($asRequest('POST', $token, null, 'Bearer ' . $adminToken)['id'] ?? null) === 2,
        'Explicit Bearer clients do not depend on cookie Origin and take precedence.');
    $assert($asRequest('GET', $token, null, 'Bearer invalid') === false, 'Invalid Bearer must not fall back to cookies.');
    $assert($asRequest('GET', $token, null, 'Basic Bearer ' . $adminToken) === false,
        'An unrelated Authorization scheme must not fall back to cookies or accept embedded Bearer.');
    $assert(str_contains($auth, "'httponly' => true") && str_contains($auth, "'samesite' => 'Lax'")
        && str_contains($auth, "'secure' => " . '$isSecure'), 'Session issuance must retain HttpOnly, SameSite=Lax and the Secure configuration.');


    $serviceWorker = $read('frontend/sw.js');
    $assert(str_contains($serviceWorker, "event.request.headers.has('Authorization')"), 'Authenticated requests must not be cached by the service worker.');
    $assert(str_contains($serviceWorker, 'isApiRequest'), 'API responses must be excluded from the service worker cache.');

    fwrite(STDOUT, "phase8-security-test: PASS\n");
} catch (Throwable $e) {
    fwrite(STDERR, "phase8-security-test: FAIL - {$e->getMessage()}\n");
    exit(1);
}
