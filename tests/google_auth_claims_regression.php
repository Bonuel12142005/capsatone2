<?php
declare(strict_types=1);

require_once __DIR__ . '/../backend/config/env.php';
require_once __DIR__ . '/../backend/services/GoogleAuthService.php';

$method = new ReflectionMethod(GoogleAuthService::class, 'validateClaims');
$method->setAccessible(true);
$valid = [
    'aud' => 'test-client.apps.googleusercontent.com',
    'iss' => 'https://accounts.google.com',
    'exp' => time() + 300,
    'sub' => 'stable-google-subject',
    'email' => 'synthetic@example.test',
    'email_verified' => true,
];
$check = static function (array $claims, bool $expected) use ($method): void {
    $actual = $method->invoke(null, $claims, ['test-client.apps.googleusercontent.com']);
    if ($actual !== $expected) exit("Google claim validation regression\n");
};

$check($valid, true);
$invalid = $valid;
$invalid['aud'] = 'wrong-client'; $check($invalid, false);
$invalid = $valid;
$invalid['exp'] = time() - 120; $check($invalid, false);
$invalid = $valid;
$invalid['iss'] = 'https://evil.example'; $check($invalid, false);
$invalid = $valid;
$invalid['email_verified'] = false; $check($invalid, false);
$invalid = $valid;
$invalid['sub'] = ''; $check($invalid, false);

echo "Google claims regression: PASS\n";
