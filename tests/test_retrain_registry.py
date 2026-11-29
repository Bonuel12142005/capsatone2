from pathlib import Path
import unittest
import sys

sys.path.insert(0, str(Path(__file__).parents[1] / 'python_ai'))
from retrain_registry import transition_allowed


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

    def test_allowed_state_transitions(self):
        self.assertTrue(transition_allowed('Queued', 'Running'))
        self.assertTrue(transition_allowed('Running', 'Evaluating'))
        self.assertTrue(transition_allowed('Evaluating', 'Completed'))
        self.assertTrue(transition_allowed('Running', 'Interrupted'))

    def test_invalid_and_terminal_transitions_are_rejected(self):
        self.assertFalse(transition_allowed('Queued', 'Completed'))
        self.assertFalse(transition_allowed('Interrupted', 'Running'))
        self.assertFalse(transition_allowed('Completed', 'Failed'))


if __name__ == '__main__':
    unittest.main()
