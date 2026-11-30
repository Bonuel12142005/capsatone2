<?php
// backend/services/GoogleAuthService.php

final class GoogleAuthService
{
    private static $tokenExchangeTransport = null;
    private static $idTokenVerifierForTests = null;

    public static function setTokenExchangeTransportForTests(?callable $transport): void
    {
        self::$tokenExchangeTransport = $transport;
    }

    public static function setIdTokenVerifierForTests(?callable $verifier): void
    {
        self::$idTokenVerifierForTests = $verifier;
    }
    private const CERTS_CACHE_FILE = __DIR__ . '/../../cache/google_certs.json';
    private const CERTS_URL = 'https://www.googleapis.com/oauth2/v3/certs';
    private const TOKENINFO_URL = 'https://oauth2.googleapis.com/tokeninfo?id_token=';

    public static function getClientId(): string
    {
        return trim((string)echotrace_env('GOOGLE_CLIENT_ID', ''));
    }

    public static function isValidPkceVerifier(string $verifier): bool
    {
        return strlen($verifier) >= 43
            && strlen($verifier) <= 128
            && preg_match('/^[A-Za-z0-9._~-]+$/', $verifier) === 1;
    }

    /**
     * Returns all recognized Google OAuth Client IDs (Web, Chrome Extension, etc.)
     *
     * @return string[]
     */
    public static function getAllowedClientIds(): array
    {
        $ids = [];
        $webId = trim((string)echotrace_env('GOOGLE_CLIENT_ID', ''));
        if ($webId !== '') {
            $ids[] = $webId;
        }

        $extId = trim((string)echotrace_env('GOOGLE_EXTENSION_CLIENT_ID', ''));
        if ($extId !== '') {
            $ids[] = $extId;
        }

        // Support optional comma-separated list
        $additional = trim((string)echotrace_env('GOOGLE_ALLOWED_CLIENT_IDS', ''));
        if ($additional !== '') {
            foreach (explode(',', $additional) as $id) {
                $id = trim($id);
                if ($id !== '' && !in_array($id, $ids, true)) {
                    $ids[] = $id;
                }
            }
        }

        return $ids;
    }

    /**
     * Verifies a Google ID token from Google Identity Services or Chrome Identity OAuth.
     *
     * Validates:
     * - Structure (3-part JWT)
     * - RS256 signature against Google's public JWK certs
     * - Audience matching any configured Client ID
     * - Issuer (accounts.google.com or https://accounts.google.com)
     * - Expiration timestamp
     * - Verified email claim
     *
     * @param string $idToken
     * @return array{sub: string, email: string, name?: string, picture?: string}|false
     */
    public static function verifyIdToken(string $idToken, ?array $audienceOverride = null): array|false
    {
        $idToken = trim($idToken);
        if ($idToken === '' || strlen($idToken) > 16384) {
            return false;
        }

        $allowedAudiences = $audienceOverride ?? self::getAllowedClientIds();
        if (empty($allowedAudiences)) {
            error_log('EchoTrace Google Auth Error: GOOGLE_CLIENT_ID is not configured in environment.');
            return false;
        }

        // Try local RS256 verification using Google public certificates first
        $verifiedClaims = self::verifyWithGoogleJwks($idToken, $allowedAudiences);
        if ($verifiedClaims !== false) {
            return $verifiedClaims;
        }

        // Fallback: Verify via Google's official tokeninfo endpoint
        return self::verifyWithTokenInfo($idToken, $allowedAudiences);
    }

    private static function verifyWithGoogleJwks(string $idToken, array $allowedAudiences): array|false
    {
        $parts = explode('.', $idToken);
        if (count($parts) !== 3) {
            return false;
        }

        [$encodedHeader, $encodedPayload, $encodedSignature] = $parts;

        $headerJson = self::base64UrlDecode($encodedHeader);
        $payloadJson = self::base64UrlDecode($encodedPayload);
        $signature = self::base64UrlDecode($encodedSignature);

        if ($headerJson === false || $payloadJson === false || $signature === false) {
            return false;
        }

        $header = json_decode($headerJson, true);
        $payload = json_decode($payloadJson, true);

        if (!is_array($header) || !is_array($payload)) {
            return false;
        }

        // Check header
        if (($header['alg'] ?? null) !== 'RS256' || empty($header['kid'])) {
            return false;
        }

        // Check essential claims
        if (!self::validateClaims($payload, $allowedAudiences)) {
            return false;
        }

        // Retrieve public JWK keys
        $jwks = self::getGooglePublicJwks();
        if (!$jwks || empty($jwks['keys'])) {
            return false;
        }

        $kid = $header['kid'];
        $matchingKey = null;
        foreach ($jwks['keys'] as $key) {
            if (($key['kid'] ?? null) === $kid && ($key['kty'] ?? null) === 'RSA') {
                $matchingKey = $key;
                break;
            }
        }

        if (!$matchingKey || empty($matchingKey['n']) || empty($matchingKey['e'])) {
            return false;
        }

        $publicKeyPem = self::jwkToPem($matchingKey['n'], $matchingKey['e']);
        if (!$publicKeyPem) {
            return false;
        }

        $dataToVerify = $encodedHeader . '.' . $encodedPayload;
        $verifyResult = openssl_verify($dataToVerify, $signature, $publicKeyPem, OPENSSL_ALGO_SHA256);

        if ($verifyResult === 1) {
            return $payload;
        }

        return false;
    }

    private static function verifyWithTokenInfo(string $idToken, array $allowedAudiences): array|false
    {
        $url = self::TOKENINFO_URL . urlencode($idToken);

        $ch = curl_init($url);
        curl_setopt_array($ch, [
            CURLOPT_RETURNTRANSFER => true,
            CURLOPT_TIMEOUT => 6,
            CURLOPT_SSL_VERIFYPEER => true,
            CURLOPT_SSL_VERIFYHOST => 2,
            CURLOPT_USERAGENT => 'EchoTrace/2.0'
        ]);

        $response = curl_exec($ch);
        $httpCode = curl_getinfo($ch, CURLINFO_HTTP_CODE);
        curl_close($ch);

        if ($httpCode !== 200 || !$response) {
            return false;
        }

        $payload = json_decode($response, true);
        if (!is_array($payload)) {
            return false;
        }

        if (!self::validateClaims($payload, $allowedAudiences)) {
            return false;
        }

        return $payload;
    }

    private static function validateClaims(array $payload, array $allowedAudiences): bool
    {
        // 1. Audience check - token aud must match any allowed client ID
        $aud = $payload['aud'] ?? null;
        if (!in_array($aud, $allowedAudiences, true)) {
            error_log('EchoTrace Google Auth: Token audience mismatch. Expected one of ' . json_encode($allowedAudiences) . ', got ' . json_encode($aud));
            return false;
        }

        // 2. Issuer check
        $iss = $payload['iss'] ?? null;
        if ($iss !== 'accounts.google.com' && $iss !== 'https://accounts.google.com') {
            error_log('EchoTrace Google Auth: Token issuer invalid: ' . json_encode($iss));
            return false;
        }

        // 3. Expiration check with a 60-second grace clock skew
        $exp = intval($payload['exp'] ?? 0);
        if ($exp <= (time() - 60)) {
            error_log('EchoTrace Google Auth: Token has expired at ' . $exp);
            return false;
        }

        // 4. Stable Subject Identifier check
        $sub = trim((string)($payload['sub'] ?? ''));
        if ($sub === '') {
            error_log('EchoTrace Google Auth: Missing sub identifier.');
            return false;
        }

        // 5. Email claim check
        $email = trim((string)($payload['email'] ?? ''));
        if ($email === '' || !filter_var($email, FILTER_VALIDATE_EMAIL)) {
            error_log('EchoTrace Google Auth: Missing or invalid email in token.');
            return false;
        }

        // 6. Email verified check
        $emailVerified = $payload['email_verified'] ?? false;
        if ($emailVerified !== true && $emailVerified !== 'true' && $emailVerified !== 1) {
            error_log('EchoTrace Google Auth: Google email is not verified.');
            return false;
        }

        return true;
    }

    private static function getGooglePublicJwks(): ?array
    {
        $cacheDir = dirname(self::CERTS_CACHE_FILE);
        if (!is_dir($cacheDir)) {
            @mkdir($cacheDir, 0755, true);
        }

        if (file_exists(self::CERTS_CACHE_FILE)) {
            $mtime = filemtime(self::CERTS_CACHE_FILE);
            if ($mtime && (time() - $mtime) < 3600 * 6) { // Cache for 6 hours
                $content = @file_get_contents(self::CERTS_CACHE_FILE);
                $cached = json_decode((string)$content, true);
                if (is_array($cached) && !empty($cached['keys'])) {
                    return $cached;
                }
            }
        }

        $ch = curl_init(self::CERTS_URL);
        curl_setopt_array($ch, [
            CURLOPT_RETURNTRANSFER => true,
            CURLOPT_TIMEOUT => 5,
            CURLOPT_SSL_VERIFYPEER => true,
            CURLOPT_SSL_VERIFYHOST => 2,
            CURLOPT_USERAGENT => 'EchoTrace/2.0'
        ]);
        $response = curl_exec($ch);
        $httpCode = curl_getinfo($ch, CURLINFO_HTTP_CODE);
        curl_close($ch);

        if ($httpCode === 200 && $response) {
            $data = json_decode($response, true);
            if (is_array($data) && !empty($data['keys'])) {
                @file_put_contents(self::CERTS_CACHE_FILE, $response);
                return $data;
            }
        }

        return null;
    }

    private static function jwkToPem(string $n, string $e): ?string
    {
        $modulus = self::base64UrlDecode($n);
        $exponent = self::base64UrlDecode($e);

        if ($modulus === false || $exponent === false) {
            return null;
        }

        $components = [
            'modulus' => pack('Ca*a*', 2, self::encodeLength(strlen($modulus)), $modulus),
            'publicExponent' => pack('Ca*a*', 2, self::encodeLength(strlen($exponent)), $exponent)
        ];

        $rsaPublicKey = pack(
            'Ca*a*a*',
            48,
            self::encodeLength(strlen($components['modulus']) + strlen($components['publicExponent'])),
            $components['modulus'],
            $components['publicExponent']
        );

        // Wrap in SubjectPublicKeyInfo structure (OID 1.2.840.113549.1.1.1 for rsaEncryption)
        $algorithmIdentifier = pack('H*', '300d06092a864886f70d0101010500');
        $bitString = pack('Ca*a*', 3, self::encodeLength(strlen($rsaPublicKey) + 1), chr(0) . $rsaPublicKey);

        $spki = pack(
            'Ca*a*a*',
            48,
            self::encodeLength(strlen($algorithmIdentifier) + strlen($bitString)),
            $algorithmIdentifier,
            $bitString
        );

        return "-----BEGIN PUBLIC KEY-----\n" . chunk_split(base64_encode($spki), 64, "\n") . "-----END PUBLIC KEY-----\n";
    }

    private static function encodeLength(int $length): string
    {
        if ($length <= 0x7F) {
            return chr($length);
        }
        $temp = ltrim(pack('N', $length), chr(0));
        return pack('Ca*', 0x80 | strlen($temp), $temp);
    }

    private static function base64UrlDecode(string $data): string|false
    {
        $remainder = strlen($data) % 4;
        if ($remainder) {
            $data .= str_repeat('=', 4 - $remainder);
        }
        return base64_decode(strtr($data, '-_', '+/'), true);
    }

    /**
     * Exchanges an authorization code with Google's token endpoint and validates the returned ID token.
     * Supports PKCE (code_verifier).
     *
     * @param string $authCode
     * @param string $redirectUri
     * @param string|null $codeVerifier
     * @param string|null $clientId OAuth client used by the caller. Public
     *        Chrome extension PKCE clients do not send a client secret.
     * @return array{claims: array, id_token: string}|false
     */
    public static function exchangeCodeForIdToken(string $authCode, string $redirectUri, ?string $codeVerifier = null, ?string $clientId = null): array|false
    {
        $clientId = trim((string)($clientId ?? self::getClientId()));
        $clientSecret = $clientId === self::getClientId()
            ? trim((string)echotrace_env('GOOGLE_CLIENT_SECRET', ''))
            : '';

        if ($clientId === '') {
            error_log('EchoTrace Google Auth: GOOGLE_CLIENT_ID is not configured.');
            return false;
        }

        $params = [
            'code' => $authCode,
            'client_id' => $clientId,
            'redirect_uri' => $redirectUri,
            'grant_type' => 'authorization_code'
        ];

        if ($clientSecret !== '') {
            $params['client_secret'] = $clientSecret;
        }

        if (!empty($codeVerifier)) {
            $params['code_verifier'] = $codeVerifier;
        }

        $tokenUrl = 'https://oauth2.googleapis.com/token';
        $formBody = http_build_query($params);
        if (is_callable(self::$tokenExchangeTransport)) {
            $transportResult = (self::$tokenExchangeTransport)($tokenUrl, 'POST', $formBody);
            $response = $transportResult['response'] ?? false;
            $httpCode = (int)($transportResult['http_code'] ?? 0);
            $curlError = (string)($transportResult['error'] ?? '');
        } else {
            $ch = curl_init($tokenUrl);
            curl_setopt_array($ch, [
                CURLOPT_POST => true,
                CURLOPT_POSTFIELDS => $formBody,
                CURLOPT_RETURNTRANSFER => true,
                CURLOPT_TIMEOUT => 10,
                CURLOPT_SSL_VERIFYPEER => true,
                CURLOPT_SSL_VERIFYHOST => 2,
                CURLOPT_HTTPHEADER => [
                    'Content-Type: application/x-www-form-urlencoded',
                    'Accept: application/json'
                ]
            ]);
            $response = curl_exec($ch);
            $httpCode = curl_getinfo($ch, CURLINFO_HTTP_CODE);
            $curlError = curl_error($ch);
            curl_close($ch);
        }

        if ($curlError) {
            error_log('EchoTrace Google Auth: cURL error during code exchange: ' . $curlError);
            return false;
        }

        if ($httpCode !== 200 || empty($response)) {
            error_log('EchoTrace Google Auth: Token exchange rejected with HTTP ' . $httpCode . ': ' . substr($response, 0, 250));
            return false;
        }

        $tokenData = json_decode($response, true);
        if (!is_array($tokenData) || empty($tokenData['id_token'])) {
            error_log('EchoTrace Google Auth: No id_token returned in exchange response.');
            return false;
        }

        $claims = self::verifyIdToken($tokenData['id_token']);
        if ($claims === false) {
            error_log('EchoTrace Google Auth: Returned id_token failed signature or claims verification.');
            return false;
        }

        return [
            'claims' => $claims,
            'id_token' => $tokenData['id_token']
        ];
    }

    /**
     * Extension web-bridge exchange. The Web client and secret stay server-side;
     * the returned Google token is never serialized to the extension.
     */
    public static function exchangeWebAuthorizationCode(
        string $authCode,
        string $redirectUri,
        string $codeVerifier,
        string $expectedNonce
    ): array|false {
        $clientId = self::getClientId();
        $clientSecret = trim((string)echotrace_env('GOOGLE_CLIENT_SECRET', ''));
        if ($clientId === '' || $clientSecret === '' || $authCode === ''
            || !self::isValidPkceVerifier($codeVerifier) || $expectedNonce === '') {
            return false;
        }

        $params = [
            'code' => $authCode,
            'client_id' => $clientId,
            'client_secret' => $clientSecret,
            'redirect_uri' => $redirectUri,
            'grant_type' => 'authorization_code',
            'code_verifier' => $codeVerifier,
        ];
        $result = self::postTokenExchange($params);
        if ($result === false) return false;

        $tokenData = json_decode((string)$result['response'], true);
        if (!is_array($tokenData) || !is_string($tokenData['id_token'] ?? null) || $tokenData['id_token'] === '') {
            error_log('EchoTrace Google extension OAuth: token endpoint response lacked an ID token.');
            return false;
        }

        $claims = is_callable(self::$idTokenVerifierForTests)
            ? (self::$idTokenVerifierForTests)($tokenData['id_token'], $clientId)
            : self::verifyIdToken($tokenData['id_token'], [$clientId]);
        if (!is_array($claims)
            || ($claims['aud'] ?? null) !== $clientId
            || !is_string($claims['nonce'] ?? null)
            || !hash_equals($expectedNonce, $claims['nonce'])) {
            error_log('EchoTrace Google extension OAuth: ID token audience or nonce rejected.');
            return false;
        }

        return ['claims' => $claims];
    }

    /** @return array{response:string,http_code:int}|false */
    private static function postTokenExchange(array $params): array|false
    {
        $tokenUrl = 'https://oauth2.googleapis.com/token';
        $formBody = http_build_query($params);
        if (is_callable(self::$tokenExchangeTransport)) {
            $transportResult = (self::$tokenExchangeTransport)($tokenUrl, 'POST', $formBody);
            $response = $transportResult['response'] ?? false;
            $httpCode = (int)($transportResult['http_code'] ?? 0);
            $curlError = (string)($transportResult['error'] ?? '');
        } else {
            $ch = curl_init($tokenUrl);
            curl_setopt_array($ch, [
                CURLOPT_POST => true,
                CURLOPT_POSTFIELDS => $formBody,
                CURLOPT_RETURNTRANSFER => true,
                CURLOPT_TIMEOUT => 10,
                CURLOPT_SSL_VERIFYPEER => true,
                CURLOPT_SSL_VERIFYHOST => 2,
                CURLOPT_HTTPHEADER => ['Content-Type: application/x-www-form-urlencoded', 'Accept: application/json'],
            ]);
            $response = curl_exec($ch);
            $httpCode = (int)curl_getinfo($ch, CURLINFO_HTTP_CODE);
            $curlError = (string)curl_error($ch);
            curl_close($ch);
        }

        if ($curlError !== '') {
            error_log('EchoTrace Google extension OAuth: token exchange transport failed.');
            return false;
        }
        if ($httpCode !== 200 || !is_string($response) || $response === '') {
            error_log('EchoTrace Google extension OAuth: token exchange rejected (HTTP ' . $httpCode . ').');
            return false;
        }
        return ['response' => $response, 'http_code' => $httpCode];
    }
}

