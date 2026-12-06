<?php
declare(strict_types=1);

// Only served by the disposable fixture runner on loopback.
header('Content-Type: application/json');
$key = getenv('ECHOTRACE_FIXTURE_AI_KEY');
if (!$key || !hash_equals($key, $_SERVER['HTTP_X_ECHOTRACE_SERVICE_KEY'] ?? '')) {
    http_response_code(401);
    exit;
}
if ($_SERVER['REQUEST_URI'] === '/rag/query') {
    echo json_encode(['success' => true, 'answer' => 'Fixture answer']);
    return;
}
if ($_SERVER['REQUEST_URI'] !== '/analyze') {
    http_response_code(404);
    exit;
}
$reviews = json_decode(file_get_contents('php://input'), true)['reviews'];
file_put_contents(__DIR__ . '/mock-ai-calls.log', "analyze\n", FILE_APPEND | LOCK_EX);
if ($reviews[0]['text'] === 'fixture-ai-failure') {
    http_response_code(503);
    exit;
}
if (str_starts_with($reviews[0]['text'], 'fixture-concurrent')) usleep(900000);
echo json_encode([
    'success' => true, 'trust_score' => 100,
    'summary' => ['strengths' => [], 'weaknesses' => [], 'recommendation' => 'Fixture recommendation'],
    'results' => array_map(static fn() => [
        'is_fake' => 0, 'confidence_score' => 20, 'classification' => 'Genuine Review',
        'sentiment' => 'Positive', 'emotion' => 'Neutral', 'toxicity' => 0, 'duplicate_group_id' => null,
        'fake_reasons' => [],
    ], $reviews),
], JSON_THROW_ON_ERROR);
