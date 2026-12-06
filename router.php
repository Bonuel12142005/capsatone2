<?php
// Root router for PHP built-in server on Railway (-t frontend router.php)
$uri = rawurldecode(parse_url($_SERVER['REQUEST_URI'] ?? '/', PHP_URL_PATH) ?: '/');

// Normalize separators before checking private paths.
$uri = str_replace(chr(92), '/', $uri);
$private = preg_match('#(?:^|/)(?:[.][^/]*(?:/|$)|(?:database|python_ai|tests|scratch)(?:/|$))#i', $uri);
$api = $uri === '/backend/api/index.php';
if ($private || (!$api && preg_match('#^/+(?:backend(?:/|$)|Dockerfile|railway[.]toml|router[.]php)#i', $uri))) {
    http_response_code(404);
    exit;
}

if ($api) {
    require __DIR__ . '/backend/api/index.php';
    return true;
}

// Serve static files from frontend/ directly
$frontendFile = realpath(__DIR__ . '/frontend' . $uri);
$frontendRoot = realpath(__DIR__ . '/frontend');
if ($uri !== '/' && $frontendFile !== false && $frontendRoot !== false
    && str_starts_with($frontendFile, $frontendRoot) && is_file($frontendFile)) {
    return false;
}

// Serve frontend homepage for root /
if ($uri === '/' || $uri === '/index.html') {
    header('Content-Type: text/html; charset=UTF-8');
    readfile(__DIR__ . '/frontend/index.html');
    return true;
}

return false;

