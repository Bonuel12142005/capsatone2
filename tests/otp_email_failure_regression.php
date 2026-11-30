<?php
$controller = file_get_contents(__DIR__ . '/../backend/controllers/AuthController.php');
$frontend = file_get_contents(__DIR__ . '/../frontend/js/app.js');
$checks = [
    'registration checks send result' => str_contains($controller, '$emailSent = $this->sendVerificationEmail($email, $username, $otp);'),
    'registration failure is safe' => str_contains($controller, 'Your account was created, but the verification email could not be sent.'),
    'resend checks send result' => str_contains($controller, 'The verification email could not be sent. Please try again.'),
    'frontend routes delivery failure to verification view' => str_contains($frontend, 'res.success || res.requires_verification'),
    'frontend preserves safe failure message' => str_contains($frontend, 'echotrace_pending_verification_error'),
];
$failed = 0;
foreach ($checks as $name => $passed) {
    echo ($passed ? '[PASS] ' : '[FAIL] ') . $name . PHP_EOL;
    $failed += $passed ? 0 : 1;
}
exit($failed === 0 ? 0 : 1);
