<?php
declare(strict_types=1);

$root = dirname(__DIR__);
$migrationDir = $root . '/database/migrations';
$dockerfilePath = $root . '/Dockerfile';
$dockerignorePath = $root . '/.dockerignore';

function migrationPackagingAssert(bool $condition, string $message): void
{
    global $checks;
    if (!$condition) {
        fwrite(STDERR, "FAIL: $message\n");
        exit(1);
    }
    $checks++;
    echo "PASS: $message\n";
}

$checks = 0;
$inventory = [];
foreach (glob($migrationDir . '/*') ?: [] as $path) {
    if (is_file($path)) $inventory[] = basename($path);
}
sort($inventory, SORT_STRING);

$dockerfile = file_get_contents($dockerfilePath);
$dockerignore = file_get_contents($dockerignorePath);
migrationPackagingAssert(is_string($dockerfile), 'Dockerfile is readable');
migrationPackagingAssert(is_string($dockerignore), 'root .dockerignore is readable');

preg_match_all('/^COPY\s+(.+?)\s+\.\/database\/migrations\/\s*$/m', $dockerfile, $copyLines);
$dockerSources = [];
foreach ($copyLines[1] as $sourceList) {
    foreach (preg_split('/\s+/', trim($sourceList)) ?: [] as $source) {
        if (str_starts_with($source, 'database/migrations/')) {
            $dockerSources[] = substr($source, strlen('database/migrations/'));
        }
    }
}
$dockerSources = array_values(array_unique($dockerSources));
$dockerSourceSet = $dockerSources;
sort($dockerSourceSet, SORT_STRING);

$ignoreSources = [];
foreach (preg_split('/\R/', $dockerignore) ?: [] as $line) {
    $line = trim($line);
    $prefix = '!database/migrations/';
    if (str_starts_with($line, $prefix)) {
        $name = substr($line, strlen($prefix));
        if ($name !== '' && !str_contains($name, '/')) $ignoreSources[] = $name;
    }
}
$ignoreSources = array_values(array_unique($ignoreSources));
sort($ignoreSources, SORT_STRING);

migrationPackagingAssert($inventory !== [], 'Migration inventory is non-empty');
migrationPackagingAssert(
    $dockerSourceSet === $inventory,
    'Dockerfile migration COPY sources exactly match every migration file on disk'
);
migrationPackagingAssert(
    $dockerSources === $inventory,
    'Dockerfile packages migrations in chronological filename order; migration execution order remains explicit in runners'
);
migrationPackagingAssert(
    $ignoreSources === $inventory,
    'Docker ignore exceptions exactly match every migration file on disk; missing=' .
        json_encode(array_values(array_diff($inventory, $ignoreSources))) . ', extra=' .
        json_encode(array_values(array_diff($ignoreSources, $inventory)))
);
foreach ($inventory as $migration) {
    migrationPackagingAssert(
        is_file($migrationDir . '/' . $migration),
        "Migration exists: $migration"
    );
}

$otpPhp = file_get_contents($migrationDir . '/20261124_add_otp_purpose.php');
$otpSql = file_get_contents($migrationDir . '/20261124_add_otp_purpose.sql');
migrationPackagingAssert(
    is_string($otpPhp) && is_string($otpSql)
        && str_contains($otpPhp, 'companion to 20261124_add_otp_purpose.sql')
        && str_contains($otpSql, 'companion to 20261124_add_otp_purpose.php'),
    'OTP PHP CLI and SQL migrations are packaged as intentional companion implementations'
);

echo "Migration packaging regression passed: $checks checks\n";
