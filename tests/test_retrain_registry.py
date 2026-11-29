from pathlib import Path
import unittest


class RetrainRegistryContractTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(__file__).parents[1]
        self.migration = (self.root / 'database/migrations/20261129_add_ai_retrain_jobs.sql').read_text(encoding='utf-8')
        self.registry = (self.root / 'python_ai/retrain_registry.py').read_text(encoding='utf-8')

    def test_migration_has_durable_job_state_and_indexes(self):
        for marker in ('ai_retrain_jobs', 'PRIMARY KEY (`job_id`)', 'metrics_json', 'diagnostic', 'idx_ai_retrain_status_updated'):
            self.assertIn(marker, self.migration)

    def test_registry_uses_transactional_shared_storage(self):
        self.assertIn('get_db_connection', self.registry)
        self.assertIn('start_transaction', self.registry)
        self.assertIn('FOR UPDATE', self.registry)
        self.assertIn("status='Interrupted'", self.registry)
        self.assertNotIn('_retrain_jobs =', self.registry)

    def test_no_automatic_resume_is_documented_in_recovery_path(self):
        self.assertIn('automatic resume is disabled', self.registry)


if __name__ == '__main__':
    unittest.main()
