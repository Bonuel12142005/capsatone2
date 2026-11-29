<?php
declare(strict_types=1);
$controller = file_get_contents(__DIR__ . '/../backend/controllers/AdminController.php');
$router = file_get_contents(__DIR__ . '/../backend/api/index.php');
$frontend = file_get_contents(__DIR__ . '/../frontend/js/app.js');
foreach ([$controller, $router, $frontend] as $source) if ($source === false) throw new RuntimeException('source missing');
foreach (['proxyRetrainService','X-EchoTrace-Service-Key:','CURLOPT_CONNECTTIMEOUT','CURLOPT_TIMEOUT','getRetrainStatus'] as $m) if (strpos($controller, $m) === false) throw new RuntimeException("controller marker missing: {$m}");
foreach (['admin/ai/retrain/status','AuthMiddleware::demandAdmin()','getRetrainStatus'] as $m) if (strpos($router, $m) === false) throw new RuntimeException("route marker missing: {$m}");
foreach (['admin/ai/retrain/status','encodeURIComponent(jobId)','Interrupted','Training status polling timed out'] as $m) if (strpos($frontend, $m) === false) throw new RuntimeException("frontend marker missing: {$m}");
if (strpos($controller, 'Retrain model pipeline completed.') !== false) throw new RuntimeException('stub remains');
echo "Admin retrain proxy contract checks passed\n";
