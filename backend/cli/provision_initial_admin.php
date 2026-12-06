<?php
declare(strict_types=1);

if (PHP_SAPI !== 'cli') {
    http_response_code(404);
    exit;
}

require_once __DIR__ . '/../services/InitialAdminProvisioning.php';

try {
    $credentials = InitialAdminProvisioning::validate(
        (string)getenv('ECHOTRACE_INITIAL_ADMIN_USERNAME'),
        (string)getenv('ECHOTRACE_INITIAL_ADMIN_EMAIL'),
        (string)getenv('ECHOTRACE_INITIAL_ADMIN_PASSWORD')
    );
    require_once __DIR__ . '/../config/env.php';
    require_once __DIR__ . '/../config/database.php';

    foreach (['ECHOTRACE_DB_HOST', 'ECHOTRACE_DB_NAME', 'ECHOTRACE_DB_USER'] as $key) {
        if (trim((string)echotrace_env($key, '')) === '') {
            throw new InvalidArgumentException('Explicitly configure the fresh database host, name, and user.');
        }
    }
    $db = (new Database())->getConnection(false);
    if (!InitialAdminProvisioning::provision($db, ...$credentials)) {
        fwrite(STDERR, "Setup refused: provisioning is complete or the database already has users.\n");
        exit(1);
    }
    fwrite(STDOUT, "Initial administrator provisioned. Clear the temporary credential variables.\n");
} catch (InvalidArgumentException $error) {
    fwrite(STDERR, $error->getMessage() . PHP_EOL);
    exit(1);
} catch (Throwable) {
    fwrite(STDERR, "Provisioning failed. Confirm the fresh-install schema and database configuration.\n");
    exit(1);
}
