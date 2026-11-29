import ast
import unittest
from pathlib import Path


ROOT = Path(__file__).parents[1]


class AIRetrainContractTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.app_source = (ROOT / 'python_ai' / 'app.py').read_text(encoding='utf-8')
        cls.tree = ast.parse(cls.app_source)
        cls.train_source = (ROOT / 'python_ai' / 'train_model.py').read_text(encoding='utf-8')

    def test_authenticated_async_routes_and_registry_are_present(self):
        self.assertIn("@app.route('/admin/ai/retrain', methods=['POST'])", self.app_source)
        self.assertIn("@app.route('/admin/ai/retrain/status', methods=['GET'])", self.app_source)
        self.assertIn('@service_auth_required', self.app_source)
        self.assertIn('retrain_registry.create_job', self.app_source)
        self.assertIn('threading.Thread', self.app_source)

    def test_candidate_output_is_configurable_and_activation_is_not_automatic(self):
        self.assertIn('ECHOTRACE_TRAIN_OUTPUT_DIR', self.train_source)
        self.assertIn("activation='not_activated'", self.app_source)
        self.assertIn('Candidate validated; active model was not changed.', self.app_source)

    def test_bounded_failure_paths_are_present(self):
        self.assertIn('subprocess.TimeoutExpired', self.app_source)
        self.assertIn('timeout=timeout', self.app_source)
        self.assertIn("retrain_registry.update_job(job_id, 'Failed'", self.app_source)


if __name__ == '__main__':
    unittest.main()
