<?php
declare(strict_types=1);

if (PHP_SAPI !== 'cli') {
    http_response_code(404);
    exit;
}

if (getenv('ECHOTRACE_APPLY_BILLING_MIGRATIONS') !== '1' || count($argv) !== 2) {
    fwrite(STDERR, "Confirm the selected schema: set ECHOTRACE_APPLY_BILLING_MIGRATIONS=1 and pass its database name.\n");
    exit(1);
}

require_once __DIR__ . '/../config/env.php';
require_once __DIR__ . '/../config/database.php';

try {
    if (trim((string)echotrace_env('ECHOTRACE_DB_HOST', '')) === ''
        || echotrace_env('ECHOTRACE_DB_NAME', '') !== $argv[1]) {
        throw new InvalidArgumentException('Explicit database host and matching schema confirmation are required.');
    }
    $db = (new Database())->getConnection(false);
    Database::applyBillingMigrations($db);
    fwrite(STDOUT, "Billing migrations applied. Billing availability was not changed.\n");
} catch (Throwable) {
    fwrite(STDERR, "Billing migration failed. Verify the selected schema and any previously committed DDL steps.\n");
    exit(1);
}
