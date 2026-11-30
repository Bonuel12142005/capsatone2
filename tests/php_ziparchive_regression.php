<?php
declare(strict_types=1);

$dockerfile = file_get_contents(__DIR__ . '/../Dockerfile');
if ($dockerfile === false || !str_contains($dockerfile, 'libzip-dev') || !preg_match('/docker-php-ext-install[^\n]*\bzip\b/', $dockerfile)) {
    exit("Dockerfile does not enable PHP ZipArchive\n");
}
echo "PHP ZipArchive configuration regression: PASS\n";
