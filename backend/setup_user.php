<?php
// Retired account bootstrap endpoint.
http_response_code(404);
if (PHP_SAPI === 'cli') {
    fwrite(STDERR, "This setup script has been retired. See the installation guide.
");
    exit(1);
}
