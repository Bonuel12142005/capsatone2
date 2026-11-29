<?php
declare(strict_types=1);

$source = file_get_contents(__DIR__ . '/../backend/controllers/ScanController.php');
if ($source === false) {
    fwrite(STDERR, "Unable to read ScanController.php\n");
    exit(1);
}

if (substr_count($source, "rtrim(echotrace_ai_url(), '/')") < 2) {
    fwrite(STDERR, "Expected scan and RAG AI calls to use echotrace_ai_url()\n");
    exit(1);
}

if (str_contains($source, 'http://127.0.0.1:5000/analyze') || str_contains($source, 'http://127.0.0.1:5000" . $endpoint')) {
    fwrite(STDERR, "Hardcoded AI loopback endpoint remains\n");
    exit(1);
}

echo "AI endpoint configuration regression: PASS\n";
