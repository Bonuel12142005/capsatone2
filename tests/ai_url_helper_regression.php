<?php
declare(strict_types=1);

require_once __DIR__ . '/../backend/config/env.php';

putenv('ECHOTRACE_AI_URL=http://ai.internal:5000/');
if (!function_exists('echotrace_ai_url') || echotrace_ai_url() !== 'http://ai.internal:5000') {
    exit("Configured AI URL helper regression\n");
}

putenv('ECHOTRACE_AI_URL=not-a-url');
if (echotrace_ai_url() !== 'http://127.0.0.1:5000') {
    exit("Invalid AI URL fallback regression\n");
}

putenv('ECHOTRACE_AI_URL');
if (echotrace_ai_url() !== 'http://127.0.0.1:5000') {
    exit("Empty AI URL fallback regression\n");
}

echo "AI URL helper regression: PASS\n";
