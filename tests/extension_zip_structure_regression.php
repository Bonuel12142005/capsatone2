<?php
declare(strict_types=1);

$root = sys_get_temp_dir() . '/echotrace-extension-fixture-' . bin2hex(random_bytes(4));
$zipPath = sys_get_temp_dir() . '/echotrace-extension-test-' . bin2hex(random_bytes(4)) . '.zip';
mkdir($root . '/scripts', 0777, true);
file_put_contents($root . '/manifest.json', '{}');
file_put_contents($root . '/scripts/config.js', 'const API_BASE = "https://echotrace.website";');

$zip = new ZipArchive();
if ($zip->open($zipPath, ZipArchive::CREATE | ZipArchive::OVERWRITE) !== true) {
    exit("Unable to create test archive\n");
}
$iterator = new RecursiveIteratorIterator(
    new RecursiveDirectoryIterator($root, RecursiveDirectoryIterator::SKIP_DOTS),
    RecursiveIteratorIterator::SELF_FIRST
);
foreach ($iterator as $file) {
    $filePath = $file->getRealPath();
    $relativePath = str_replace('\\', '/', substr($filePath, strlen($root) + 1));
    if ($relativePath === '' || str_starts_with($relativePath, '/') || str_contains($relativePath, '../')) {
        exit("Unsafe archive path\n");
    }
    if ($file->isDir()) $zip->addEmptyDir($relativePath);
    else $zip->addFile($filePath, $relativePath);
}
$zip->close();

$check = new ZipArchive();
$check->open($zipPath);
$names = [];
for ($i = 0; $i < $check->numFiles; $i++) $names[] = $check->getNameIndex($i);
$check->close();
if (!in_array('manifest.json', $names, true) || !in_array('scripts/config.js', $names, true)) exit("Required root entries missing\n");
foreach ($names as $name) {
    if (str_starts_with($name, '/') || str_starts_with($name, 'var/') || str_contains($name, '../') || str_starts_with($name, 'chrome_extension/')) exit("Invalid archive entry: $name\n");
}
unlink($zipPath);
unlink($root . '/scripts/config.js');
rmdir($root . '/scripts');
unlink($root . '/manifest.json');
rmdir($root);
echo "extension ZIP structure regression: PASS\n";
