<?php
declare(strict_types=1);

$dockerfile = file_get_contents(__DIR__ . '/../Dockerfile');
if ($dockerfile === false || !str_contains($dockerfile, 'COPY chrome_extension/ ./chrome_extension/')) {
    exit("PHP image does not package chrome_extension\n");
}
echo "PHP extension packaging regression: PASS\n";
