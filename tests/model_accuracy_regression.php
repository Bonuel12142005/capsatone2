<?php

declare(strict_types=1);

/**
 * Isolated regression test for the Model Accuracy metric path.
 * No database, HTTP request, Docker runtime, or production service is used.
 */
require_once __DIR__ . '/../backend/controllers/AdminController.php';

$root = dirname(__DIR__);
$controller = (new ReflectionClass('AdminController'))->newInstanceWithoutConstructor();
$evaluation = $controller->getModelEvaluation();

$assert = static function (bool $condition, string $message): void {
    if (!$condition) {
        throw new RuntimeException($message);
    }
};

$assert(($evaluation['status'] ?? null) === 'evaluated', 'Expected evaluated model status.');
$assert(($evaluation['test_accuracy'] ?? null) === 98.28, 'Expected verified held-out accuracy.');
$assert(($evaluation['test_samples'] ?? null) === 291, 'Expected test_size to map to 291 test samples.');
$assert(($evaluation['dataset_scope'] ?? null) === 'synthetic_labeled_data', 'Expected evaluation scope metadata.');

$dockerfile = file_get_contents($root . '/Dockerfile');
$dockerignore = file_get_contents($root . '/.dockerignore');
$assert(is_string($dockerfile) && str_contains($dockerfile, 'COPY python_ai/models/training_metrics.json'), 'Metrics artifact is not copied into the PHP image.');
$assert(is_string($dockerfile) && str_contains($dockerfile, 'COPY python_ai/models/fake_review_model.pkl'), 'Model artifact is not copied into the PHP image.');
$assert(is_string($dockerignore) && str_contains($dockerignore, '!python_ai/models/training_metrics.json'), 'Metrics artifact remains excluded from the build context.');
$assert(is_string($dockerignore) && str_contains($dockerignore, '!python_ai/models/fake_review_model.pkl'), 'Model artifact remains excluded from the build context.');

echo "Model accuracy regression passed: evaluated, 98.28%, 291 held-out samples.\n";
