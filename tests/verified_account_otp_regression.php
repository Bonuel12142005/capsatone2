<?php
$controller = file_get_contents(__DIR__ . '/../backend/controllers/AuthController.php');
$frontend = file_get_contents(__DIR__ . '/../frontend/js/app.js');
$checks = [
    'password login requires verification only for empty persisted status' => str_contains($controller, 'empty($user[\'google_id\']) && empty($user[\'email_verified_at\'])'),
    'verified Google account bypasses login OTP' => substr_count($controller, 'if (!empty($user[\'email_verified_at\']))') >= 2,
    'verified account receives normal authenticated session' => substr_count($controller, 'issueAuthenticatedSession($user') >= 2,
    'OTP verification persists the account status' => str_contains($controller, 'markEmailVerified((int)$user[\'id\'])'),
    'frontend dashboard redirect requires success' => str_contains($frontend, 'if (res.success) {') && str_contains($frontend, 'navigateTo(\'dashboard\')'),
    'frontend verification route requires explicit server flag' => str_contains($frontend, 'res.requires_verification'),
    'website Google login preserves remember-me request' => str_contains($frontend, "loginWithGoogle(response.credential, rememberMe)"),
    'extension exchange preserves session-cookie default when remember-me is absent' => str_contains($controller, 'issueAuthenticatedSession($user, !empty($data[\'remember_me\']) || !empty($data[\'rememberMe\']))'),
    'extension exchange still sends PKCE verifier' => str_contains($controller, 'exchangeCodeForIdToken($code, $redirectUri, $codeVerifier, $extensionClientId)'),
];
$failed = 0;
foreach ($checks as $name => $passed) {
    echo ($passed ? '[PASS] ' : '[FAIL] ') . $name . PHP_EOL;
    $failed += $passed ? 0 : 1;
}
exit($failed === 0 ? 0 : 1);
