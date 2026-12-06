<?php
declare(strict_types=1);

// Explicit, repeat-safe companion to 20261124_add_otp_purpose.sql.
if (PHP_SAPI !== 'cli') {
    http_response_code(404);
    exit;
}
if (getenv('ECHOTRACE_APPLY_OTP_MIGRATION') !== '1' || count($argv) !== 2) {
    fwrite(STDERR, "Set ECHOTRACE_APPLY_OTP_MIGRATION=1 and pass the explicitly selected database name.\n");
    exit(1);
}

require_once __DIR__ . '/../../backend/config/env.php';
require_once __DIR__ . '/../../backend/config/database.php';
require_once __DIR__ . '/../../backend/services/OtpPurposeMigration.php';

try {
    if (trim((string)echotrace_env('ECHOTRACE_DB_HOST', '')) === ''
        || echotrace_env('ECHOTRACE_DB_NAME', '') !== $argv[1]) {
        throw new InvalidArgumentException('Explicit database host and matching schema confirmation are required.');
    }
    $db = (new Database())->getConnection(false);
    OtpPurposeMigration::apply($db);
    fwrite(STDOUT, "OTP purpose migration complete; existing challenge rows were preserved.\n");
} catch (Throwable) {
    fwrite(STDERR, "OTP purpose migration failed. Verify the selected schema and migration state.\n");
    exit(1);
}
