"""Integration tests for the durable registry against a CI-only MySQL service.

These tests never invoke the training pipeline. They use separate Python
processes against the same disposable database to exercise shared state.
"""
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

import mysql.connector


ROOT = Path(__file__).parents[1]
MIGRATION = ROOT / "database/migrations/20261129_add_ai_retrain_jobs.sql"


def run_worker(code: str) -> dict:
    env = os.environ.copy()
    env["PYTHONPATH"] = str(ROOT / "python_ai")
    result = subprocess.run(
        [sys.executable, "-c", code],
        cwd=ROOT,
        env=env,
        text=True,
        capture_output=True,
        check=False,
    )
    if result.returncode:
        raise AssertionError(f"worker failed: {result.stderr[-2000:]}")
    return json.loads(result.stdout)


def run_registry_worker(operation: str, *args, **kwargs) -> dict:
    payload = json.dumps({'operation': operation, 'args': args, 'kwargs': kwargs})
    code = f"""
import datetime
import json
import retrain_registry as r

payload = json.loads({payload!r})
result = getattr(r, payload["operation"])(*payload["args"], **payload["kwargs"])

def encode(value):
    if isinstance(value, (datetime.datetime, datetime.date)):
        return value.isoformat()
    raise TypeError(f"unsupported JSON value: {{type(value).__name__}}")

print(json.dumps(result, default=encode))
"""
    return run_worker(code)


class MySQLRetrainRegistryIntegrationTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        required = ("ECHOTRACE_DB_HOST", "ECHOTRACE_DB_NAME", "ECHOTRACE_DB_USER", "ECHOTRACE_DB_PASSWORD")
        if any(not os.environ.get(key) for key in required):
            raise unittest.SkipTest("CI database environment is not configured")
        cls.connection = mysql.connector.connect(
            host=os.environ["ECHOTRACE_DB_HOST"],
            port=int(os.environ.get("ECHOTRACE_DB_PORT", "3306")),
            database=os.environ["ECHOTRACE_DB_NAME"],
            user=os.environ["ECHOTRACE_DB_USER"],
            password=os.environ["ECHOTRACE_DB_PASSWORD"],
        )
        migration = MIGRATION.read_text(encoding="utf-8")
        cursor = cls.connection.cursor()
        for statement in migration.split(";"):
            if statement.strip():
                cursor.execute(statement)
        cls.connection.commit()
        cursor.close()
        cls.prefix = "ci-" + next(tempfile._get_candidate_names())

    @classmethod
    def tearDownClass(cls):
        if getattr(cls, "connection", None):
            cursor = cls.connection.cursor()
            cursor.execute("DELETE FROM ai_retrain_jobs WHERE job_id LIKE %s", (cls.prefix + "%",))
            cls.connection.commit()
            cursor.close()
            cls.connection.close()

    def test_state_is_visible_across_separate_workers(self):
        job_id = self.prefix + "-shared"
        create = run_registry_worker('create_job', job_id, '/tmp/ci-candidate')
        self.assertEqual(create["status"], "Queued")
        read = run_registry_worker('get_job', job_id)
        self.assertEqual(read["job_id"], job_id)
        self.assertTrue(run_registry_worker('update_job', job_id, 'Running'))
        self.assertTrue(run_registry_worker('update_job', job_id, 'Evaluating'))
        self.assertTrue(run_registry_worker(
            'update_job', job_id, 'Completed',
            validation='passed', metrics_json='{"accuracy": 0.91}',
            diagnostic='bounded diagnostic'))
        terminal = run_registry_worker('get_job', job_id)
        self.assertEqual(terminal["status"], "Completed")
        self.assertEqual(terminal["metrics"], {"accuracy": 0.91})
        self.assertEqual(terminal["diagnostic"], "bounded diagnostic")

    def test_active_job_rejects_second_job_and_unknown_is_empty(self):
        first = self.prefix + "-active"
        second = self.prefix + "-second"
        run_registry_worker('create_job', first, '/tmp/ci-candidate')
        result = run_registry_worker('create_job', second, '/tmp/ci-candidate')
        self.assertTrue(result["busy"])
        self.assertTrue(run_registry_worker('update_job', first, 'Running'))
        self.assertTrue(run_registry_worker('update_job', first, 'Evaluating'))
        self.assertTrue(run_registry_worker('update_job', first, 'Completed', validation='passed'))
        self.assertIsNone(run_registry_worker('get_job', 'unknown-ci-job'))

    def test_interrupted_state_is_persisted_without_resume(self):
        job_id = self.prefix + "-interrupted"
        run_registry_worker('create_job', job_id, '/tmp/ci-candidate')
        run_registry_worker('update_job', job_id, 'Interrupted',
                            diagnostic='Job was interrupted; automatic resume is disabled.')
        state = run_registry_worker('get_job', job_id)
        self.assertEqual(state["status"], "Interrupted")
        self.assertIn("automatic resume is disabled", state["diagnostic"])


if __name__ == "__main__":
    unittest.main()
