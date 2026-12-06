<?php
declare(strict_types=1);

require_once __DIR__ . '/../backend/services/BillingMigrations.php';

$checks = 0;
function expectSchema(bool $condition, string $label): void
{
    global $checks;
    if (!$condition) throw new RuntimeException('FAIL: ' . $label);
    $checks++;
    echo 'PASS: ' . $label . PHP_EOL;
}

function rejectsSnapshot(array $snapshot, string $label): void
{
    try {
        BillingMigrations::validateSnapshot($snapshot);
    } catch (RuntimeException $error) {
        expectSchema(str_contains($error->getMessage(), 'Billing schema drift:'), $label);
        return;
    }
    expectSchema(false, $label);
}

$requirements = BillingMigrations::requirements();
$valid = [];
foreach ($requirements as $table => $required) {
    $foreignKeys = [];
    foreach ($required['foreign_keys'] as $name => $deleteRule) {
        $foreignKeys[$name] = $deleteRule ?? 'NO ACTION';
    }
    $valid[$table] = [
        'columns' => $required['columns'],
        'indexes' => $required['indexes'],
        'foreign_keys' => $foreignKeys,
    ];
}

BillingMigrations::validateSnapshot($valid);
expectSchema(true, 'Complete schema contract passes without a database connection');

$partialActors = $valid;
unset($partialActors['billing_payments']['foreign_keys']['fk_bill_payment_reviewer']);
unset($partialActors['billing_audit_events']['foreign_keys']['fk_bill_audit_actor']);
BillingMigrations::validateSnapshot($partialActors, false, false);
expectSchema(true, 'Intermediate snapshot permits actor keys for the ordered retention migration to recover');

$missingTable = $valid;
unset($missingTable['billing_plans']);
rejectsSnapshot($missingTable, 'Missing billing table is rejected');

$missingColumn = $valid;
$missingColumn['billing_payments']['columns'] = array_values(array_diff(
    $missingColumn['billing_payments']['columns'], ['reviewer_user_id']
));
rejectsSnapshot($missingColumn, 'Missing required column is rejected');

$missingIndex = $valid;
$missingIndex['billing_payment_proofs']['indexes'] = array_values(array_diff(
    $missingIndex['billing_payment_proofs']['indexes'], ['uq_bill_proof_object']
));
rejectsSnapshot($missingIndex, 'Missing required index is rejected');

$missingProofHashIndex = $valid;
$missingProofHashIndex['billing_payment_proofs']['indexes'] = array_values(array_diff(
    $missingProofHashIndex['billing_payment_proofs']['indexes'], ['uq_bill_proof_sha256']
));
rejectsSnapshot($missingProofHashIndex, 'Missing unique proof-content index is rejected');

$missingForeignKey = $valid;
unset($missingForeignKey['billing_payments']['foreign_keys']['fk_bill_payment_reviewer']);
rejectsSnapshot($missingForeignKey, 'Missing reviewer foreign key is rejected');

$wrongReviewerRule = $valid;
$wrongReviewerRule['billing_payments']['foreign_keys']['fk_bill_payment_reviewer'] = 'SET NULL';
rejectsSnapshot($wrongReviewerRule, 'Reviewer foreign key without RESTRICT is rejected');

$wrongActorRule = $valid;
$wrongActorRule['billing_audit_events']['foreign_keys']['fk_bill_audit_actor'] = 'SET NULL';
rejectsSnapshot($wrongActorRule, 'Audit actor foreign key without RESTRICT is rejected');

$migrationFiles = [
    ['name'=>'20261124_add_otp_purpose.php','runner'=>false],
    ['name'=>'20261124_add_otp_purpose.sql','runner'=>false],
    ['name'=>'20261201_create_google_extension_oauth_transactions.sql','runner'=>false],
    ['name'=>'20261203_create_billing_foundation.sql','runner'=>true],
    ['name'=>'20261203_seed_billing_plan_identities.sql','runner'=>true],
    ['name'=>'20261204_restrict_billing_actor_deletion.sql','runner'=>true],
    ['name'=>'20261205_unique_billing_proof_sha256.sql','runner'=>true],
];
$migrationRunner = file_get_contents(__DIR__ . '/../backend/services/BillingMigrations.php');
$dockerfile = file_get_contents(__DIR__ . '/../Dockerfile');
$dockerignore = file_get_contents(__DIR__ . '/../.dockerignore');
$shipped = is_string($migrationRunner) && is_string($dockerfile) && is_string($dockerignore);
foreach ($migrationFiles as $migration) {
    $file = $migration['name'];
    $shipped = $shipped && is_file(__DIR__ . '/../database/migrations/' . $file)
        && (!$migration['runner'] || str_contains($migrationRunner, "'$file'"))
        && str_contains($dockerfile, 'database/migrations/' . $file)
        && str_contains($dockerignore, '!database/migrations/' . $file);
}
 $migrationOrder = substr((string)$migrationRunner,
    (int)strpos((string)$migrationRunner, 'private const MIGRATIONS = ['));
$orderNeedles = ["'20261203_create_billing_foundation.sql'", "'20261203_seed_billing_plan_identities.sql'",
    'self::ACTOR_RETENTION_MIGRATION', 'self::PROOF_HASH_MIGRATION'];
foreach ($orderNeedles as $orderedMigration) {
    $migrationPosition = strpos((string)$migrationOrder, $orderedMigration);
    $shipped = $shipped && $migrationPosition !== false;
    $migrationPositions[] = $migrationPosition;
}
$shipped = $shipped && $migrationPositions === array_values($migrationPositions)
    && $migrationPositions === (function(array $positions): array { sort($positions); return $positions; })($migrationPositions);
expectSchema($shipped, 'Ordered billing migrations are present and included in the Docker context and image declaration');

echo "Schema validation unit checks passed: $checks" . PHP_EOL;
