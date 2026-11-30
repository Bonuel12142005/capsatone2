<?php
declare(strict_types=1);

$ignore = file_get_contents(__DIR__ . '/../.dockerignore');
$manifest = file_exists(__DIR__ . '/../chrome_extension/manifest.json');
if ($ignore === false || !$manifest || !str_contains($ignore, '!chrome_extension/**')) {
    exit("chrome_extension is not available in the Docker build context\n");
}
echo "Docker context extension regression: PASS\n";
