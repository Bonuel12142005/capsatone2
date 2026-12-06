"""Static allowlist regression for the python_ai Docker build context."""

from pathlib import Path
import unittest


REPO = Path(__file__).resolve().parents[1]
CONTEXT = REPO / "python_ai"
DOCKERIGNORE = CONTEXT / ".dockerignore"
DOCKERFILE = CONTEXT / "Dockerfile"

RUNTIME_FILES = {
    "__init__.py",
    "app.py",
    "db.py",
    "retrain_registry.py",
    "ocr_pipeline.py",
    "requirements.txt",
    # The admin retraining endpoint launches this script and it imports data_loader.
    "train_model.py",
    "data_loader.py",
    "models/__init__.py",
    "models/classifier.py",
    "models/nlp_analysis.py",
    "models/fake_review_model.pkl",
    "models/tfidf_vectorizer.pkl",
    "models/model_metadata.json",
    "models/training_metrics.json",
    "models/rag_vector_store.pkl",
    "preprocessing/__init__.py",
    "preprocessing/text_cleaner.py",
    "rag/__init__.py",
    "rag/vector_store.py",
    "rag/knowledge_base.py",
    "rag/rag_engine.py",
    "utils/report_export.py",
    "tessdata/eng.traineddata",
    "tessdata/tgl.traineddata",
    "tessdata/osd.traineddata",
}

EXCLUDED_PATHS = {
    "models/fake_review_model_phase1.pkl",
    "models/tfidf_vectorizer_phase1.pkl",
    "models/training_metrics_phase1.json",
    "models/fake_review_model.bak.pkl",
    "models/tfidf_vectorizer.bak.pkl",
    "models/training_metrics.bak.json",
    "models/model_metadata.pkl",
    "models/model_metadata.json.before-metadata-restore",
    "synthetic_reviews.csv",
    "synthetic_reviews.json",
    "synthetic_reviews_compact.json",
    "synthetic_reviews_v2.csv",
    "generate_dataset_v2.py",
    "real_world/PARTICIPANT_CONSENT.md",
    "real_world/participant_reviews_template.csv",
    "real_world/reviews_template.csv",
    "real_world/reviewer_labels_template.csv",
    "real_world/adjudications_template.csv",
    "real_world/SOURCE_ASSESSMENT.csv",
    "tests/test_fixture.py",
    "__pycache__/app.cpython-314.pyc",
    ".env",
    ".env.production",
}


def context_allowlist() -> tuple[set[str], set[str], list[str]]:
    lines = [line.strip() for line in DOCKERIGNORE.read_text(encoding="utf-8").splitlines()]
    rules = [line for line in lines if line and not line.startswith("#")]
    if not rules or rules[0] != "**":
        raise AssertionError("python_ai/.dockerignore must deny all paths first with **")
    negations = [rule[1:] for rule in rules[1:] if rule.startswith("!")]
    if len(negations) != len(rules) - 1:
        raise AssertionError("Only exact negated allowlist paths may follow the deny-all rule")
    if any(any(char in path for char in "*?[]") for path in negations):
        raise AssertionError("Wildcard exceptions can admit unreviewed files into the image")
    paths = set(negations)
    directories = {path for path in paths if path.endswith("/")}
    files = paths - directories
    return files, directories, rules


class PythonAiDockerContextRegression(unittest.TestCase):
    def test_build_context_is_denied_by_default_and_allowlist_is_exact(self) -> None:
        files, directories, rules = context_allowlist()
        required_directories = {
            str(parent).replace("\\", "/") + "/"
            for name in RUNTIME_FILES
            for parent in Path(name).parents
            if str(parent) != "."
        }
        self.assertEqual(rules[0], "**")
        self.assertEqual(files, RUNTIME_FILES)
        self.assertEqual(directories, required_directories)

    def test_all_runtime_imports_assets_and_model_artifacts_are_included(self) -> None:
        files, _, _ = context_allowlist()
        for relative in sorted(RUNTIME_FILES):
            with self.subTest(path=relative):
                self.assertIn(relative, files)
                self.assertTrue((CONTEXT / relative).is_file(), f"Missing runtime file: {relative}")

    def test_historical_data_fixtures_secrets_and_caches_are_excluded(self) -> None:
        files, directories, _ = context_allowlist()
        for relative in sorted(EXCLUDED_PATHS):
            with self.subTest(path=relative):
                self.assertNotIn(relative, files)
                self.assertNotIn(relative + "/", directories)
        # A future file under an allowed directory remains denied unless its exact
        # path is added to the reviewed allowlist.
        for relative in (
            "models/future-backup.pkl",
            "rag/__pycache__/vector_store.pyc",
            "real_world/future_collection.csv",
            "tests/future_fixture.py",
        ):
            self.assertNotIn(relative, files)

    def test_dockerfile_copies_only_the_filtered_python_context(self) -> None:
        dockerfile = DOCKERFILE.read_text(encoding="utf-8")
        self.assertIn("COPY requirements.txt .", dockerfile)
        self.assertIn("COPY . .", dockerfile)
        self.assertIn("app:app", dockerfile)
        self.assertIn("TESSDATA_PREFIX=/app/tessdata", dockerfile)
        self.assertTrue(DOCKERIGNORE.is_file())
        files, _, _ = context_allowlist()
        for language_data in ("tessdata/eng.traineddata", "tessdata/tgl.traineddata", "tessdata/osd.traineddata"):
            self.assertIn(language_data, files)


if __name__ == "__main__":
    unittest.main()
