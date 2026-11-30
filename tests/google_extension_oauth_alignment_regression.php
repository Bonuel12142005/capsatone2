<?php
declare(strict_types=1);

require_once __DIR__ . '/../backend/config/env.php';
require_once __DIR__ . '/../backend/services/GoogleAuthService.php';
require_once __DIR__ . '/../backend/controllers/AuthController.php';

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
