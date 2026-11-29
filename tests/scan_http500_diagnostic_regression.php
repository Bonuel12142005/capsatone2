<?php
declare(strict_types=1);

$source = file_get_contents(__DIR__ . '/../backend/api/index.php');
if ($source === false) exit("Unable to read API source\n");
foreach (['X-EchoTrace-Request-ID', 'scan_request_fatal', 'scan_request_exception', 'manual_reviews_controller', 'source_file', 'exception_class', 'request_id'] as $required) {
    if (!str_contains($source, $required)) exit("Missing diagnostic marker: {$required}\n");
}
if (preg_match('/error_log\([^;]*(review_text|request_payload|Authorization|Bearer|cookie|token)/i', $source)) {
    exit("Potential sensitive diagnostic logging detected\n");
}
echo "scan HTTP 500 diagnostic safeguards: PASS\n";
