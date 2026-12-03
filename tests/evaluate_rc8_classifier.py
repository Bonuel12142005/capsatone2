"""Compare the frozen classifier on the existing group-aware synthetic test split."""

import argparse
import sys
from pathlib import Path

from sklearn.metrics import classification_report, confusion_matrix

root = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(root / "python_ai"))

from data_loader import group_aware_split, load_records
from models import classifier


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--baseline-models", type=Path, required=True)
    baseline = parser.parse_args().baseline_models
    records = []
    fingerprints = set()
    for filename in ("synthetic_reviews.csv", "synthetic_reviews_v2.csv"):
        for record in load_records(str(root / "python_ai" / filename)):
            fingerprint = " ".join(sorted(record.text.split()))
            if fingerprint not in fingerprints:
                records.append(record)
                fingerprints.add(fingerprint)
    _, test = group_aware_split(records, test_size=0.20, random_seed=42)
    texts = [record.text for record in test]
    labels = [record.label for record in test]
    for name, models in (("RC v7 source baseline", baseline), ("RC v8", root / "python_ai" / "models")):
        classifier.MODEL_PATH = str(models / "fake_review_model.pkl")
        classifier.VECTORIZER_PATH = str(models / "tfidf_vectorizer.pkl")
        classifier.METADATA_PATH = str(models / "model_metadata.json")
        model = classifier.FakeReviewClassifier()
        if not model.is_ready:
            raise RuntimeError(f"{name} model artifacts could not be loaded")
        predictions = [result[0] for result in model.predict_batch(texts, texts)]
        print(f"{name}, {len(test)} reviews, threshold {model.decision_threshold}")
        print(classification_report(labels, predictions, labels=[0, 1], target_names=["genuine", "fake"], digits=4))
        print(confusion_matrix(labels, predictions, labels=[0, 1]))


if __name__ == "__main__":
    main()
