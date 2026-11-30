<?php
declare(strict_types=1);

require_once __DIR__ . '/../backend/config/env.php';
require_once __DIR__ . '/../backend/services/GoogleAuthService.php';
require_once __DIR__ . '/../backend/controllers/AuthController.php';

$controller = (new ReflectionClass(AuthController::class))->newInstanceWithoutConstructor();
$validRedirect = 'https://' . str_repeat('a', 32) . '.chromiumapp.org/';
$validVerifier = str_repeat('A', 43);
$invoke = static fn(array $data): array => $controller->googleCodeExchange($data);
$base = ['code' => 'synthetic-code', 'redirect_uri' => $validRedirect, 'code_verifier' => $validVerifier];

$missing = $base; unset($missing['code_verifier']);
if (($invoke($missing)['status'] ?? 0) !== 400) exit("Missing PKCE verifier was accepted\n");
$empty = $base; $empty['code_verifier'] = '';
if (($invoke($empty)['status'] ?? 0) !== 400) exit("Empty PKCE verifier was accepted\n");
$invalid = $base; $invalid['code_verifier'] = str_repeat('!', 43);
if (($invoke($invalid)['status'] ?? 0) !== 400) exit("Invalid PKCE verifier was accepted\n");
$badRedirect = $base; $badRedirect['redirect_uri'] = 'https://example.com/callback';
if (($invoke($badRedirect)['status'] ?? 0) !== 400) exit("Invalid extension redirect was accepted\n");
putenv('GOOGLE_EXTENSION_CLIENT_ID=');
if (($invoke($base)['status'] ?? 0) !== 503) exit("Valid PKCE path did not reach extension configuration gate\n");

putenv('GOOGLE_CLIENT_ID=web-client');
putenv('GOOGLE_EXTENSION_CLIENT_ID=extension-client');
putenv('GOOGLE_CLIENT_SECRET=must-not-be-sent');
$captured = null;
GoogleAuthService::setTokenExchangeTransportForTests(static function (string $url, string $method, string $body) use (&$captured): array {
    $captured = ['url' => $url, 'method' => $method, 'fields' => []];
    parse_str($body, $captured['fields']);
    return ['http_code' => 400, 'response' => '{"error":"invalid_grant"}'];
});
$exchange = GoogleAuthService::exchangeCodeForIdToken('synthetic-code', $validRedirect, $validVerifier, 'extension-client');
GoogleAuthService::setTokenExchangeTransportForTests(null);
if (!is_array($captured) || $captured['url'] !== 'https://oauth2.googleapis.com/token' || $captured['method'] !== 'POST') exit("Token exchange transport was not captured\n");
if (($captured['fields']['client_id'] ?? '') !== 'extension-client') exit("Extension client ID was not transmitted\n");
if (($captured['fields']['code'] ?? '') !== 'synthetic-code' || ($captured['fields']['code_verifier'] ?? '') !== $validVerifier || ($captured['fields']['redirect_uri'] ?? '') !== $validRedirect) exit("PKCE exchange fields were not transmitted correctly\n");
if (array_key_exists('client_secret', $captured['fields'])) exit("Client secret was transmitted to extension exchange\n");
if ($exchange !== false) exit("Synthetic rejected exchange was accepted\n");

$source = file_get_contents(__DIR__ . '/../backend/controllers/AuthController.php');
$service = file_get_contents(__DIR__ . '/../backend/services/GoogleAuthService.php');
if ($source === false || $service === false) exit("Unable to read OAuth sources\n");

if (!str_contains($source, "echotrace_env('GOOGLE_EXTENSION_CLIENT_ID'")) exit("Extension client ID is not selected for exchange\n");
if (!str_contains($source, 'exchangeCodeForIdToken($code, $redirectUri, $codeVerifier, $extensionClientId)')) exit("Extension exchange does not pass its client ID\n");
if (!str_contains($service, '\'client_id\' => $clientId')) exit("Token exchange client ID is not propagated\n");
if (!str_contains($service, '$clientSecret = $clientId === self::getClientId()')) exit("Secret handling is not separated by client\n");
if (!str_contains($source, 'chromiumapp\\.org')) exit("Extension redirect validation is missing\n");

$claimsMethod = new ReflectionMethod(GoogleAuthService::class, 'validateClaims');
$claimsMethod->setAccessible(true);
$claims = ['aud' => 'ext-client', 'iss' => 'https://accounts.google.com', 'exp' => time() + 300, 'sub' => 'sub', 'email' => 'test@example.test', 'email_verified' => true];
if (!$claimsMethod->invoke(null, $claims, ['web-client', 'ext-client'])) exit("Allowed extension audience rejected\n");
$claims['aud'] = 'wrong-client';
if ($claimsMethod->invoke(null, $claims, ['web-client', 'ext-client'])) exit("Wrong audience accepted\n");

echo "Google extension OAuth alignment regression: PASS\n";
