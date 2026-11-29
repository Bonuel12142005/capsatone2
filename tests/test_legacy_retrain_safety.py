import ast
import unittest
from pathlib import Path


ROOT = Path(__file__).parents[1]


class LegacyRetrainSafetyTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.source = (ROOT / 'python_ai' / 'app.py').read_text(encoding='utf-8')
        cls.tree = ast.parse(cls.source)
        cls.retrain = next(
            node for node in cls.tree.body
            if isinstance(node, ast.FunctionDef) and node.name == 'retrain'
        )
        cls.route_start = cls.source.index("@app.route('/retrain', methods=['POST'])")
        cls.route_end = cls.source.index("# Admin report generation endpoints", cls.route_start)
        cls.route_source = cls.source[cls.route_start:cls.route_end]

    def test_legacy_route_remains_authenticated_and_returns_deprecation(self):
        self.assertIn('@service_auth_required', self.route_source)
        self.assertIn('legacy retrain endpoint is disabled', self.route_source)
        self.assertIn('}), 410', self.route_source)

    def test_legacy_route_cannot_train_or_reload_active_model(self):
        forbidden = ('subprocess.run', 'train_model.py', 'FakeReviewClassifier', 'classifier =')
        for marker in forbidden:
            self.assertNotIn(marker, self.route_source)

    def test_supported_durable_route_remains_present(self):
        self.assertIn("@app.route('/admin/ai/retrain', methods=['POST'])", self.source)
        self.assertIn("@app.route('/admin/ai/retrain/status', methods=['GET'])", self.source)


if __name__ == '__main__':
    unittest.main()
