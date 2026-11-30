<?php
declare(strict_types=1);

$html = file_get_contents(__DIR__ . '/../frontend/index.html');
$api = file_get_contents(__DIR__ . '/../backend/api/index.php');
if ($html === false || $api === false) exit("Unable to read download sources\n");
if (!str_contains($html, 'href="backend/api/index.php?route=extension/download"')) exit("Get Chrome Extension link is not dynamic\n");
if (str_contains($html, 'href="assets/EchoTrace_Extension.zip"')) exit("Stale extension asset link remains\n");
if (!str_contains($api, '$relativePath = substr($filePath, strlen($extDir) + 1);')) exit("Archive root packaging is not configured\n");
if (!str_contains($api, '$extDir = realpath(__DIR__ . \'/../../chrome_extension\');')) exit("Extension directory is not canonicalized\n");
if (str_contains($api, "'echotrace-extension/' . substr(\$filePath")) exit("Nested archive packaging remains\n");
echo "extension download regression: PASS\n";
