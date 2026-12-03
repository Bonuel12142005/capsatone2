"""Exercise Tesseract with screenshots rendered from existing EchoTrace review text."""

import argparse
import csv
import importlib.util
import io
import os
from pathlib import Path
import logging
import sys
from difflib import SequenceMatcher
from textwrap import wrap

from PIL import Image, ImageDraw, ImageFont

ROOT = Path(__file__).resolve().parents[1]
os.environ.setdefault("TESSDATA_PREFIX", str(ROOT / "python_ai" / "tessdata"))
sys.path.insert(0, str(ROOT / "python_ai"))
import ocr_pipeline


def read_reviews():
    with (ROOT / "python_ai" / "synthetic_reviews_v2.csv").open(encoding="utf-8-sig", newline="") as stream:
        records = list(csv.DictReader(stream))
    return [
        next(record["review_text"] for record in records
             if record["language"].casefold() == language and record["label"] == label
             and record["review_text"].isascii() and 50 < len(record["review_text"]) < 135)
        for language in ("english", "tagalog", "taglish")
        for label in ("0", "1")
    ]


def render(reviews, *, dark, low_resolution, dense, tilt):
    image = Image.new("L", (510, 200), 24 if dark else 247)
    draw = ImageDraw.Draw(image)
    font = ImageFont.load_default(size=16)
    for index, review in enumerate(reviews):
        position = 12 + index * (68 if dense else 102)
        text = "\n".join(wrap(review, width=56))
        draw.multiline_text((12, position), text, fill=230 if dark else 30, font=font, spacing=3)
    if tilt:
        image = image.rotate(tilt, resample=Image.Resampling.BICUBIC, fillcolor=24 if dark else 247)
    if low_resolution:
        image = image.resize((340, 133), Image.Resampling.LANCZOS)
    buffer = io.BytesIO()
    image.save(buffer, format="PNG")
    return buffer.getvalue()


def measure(pipeline, fixtures):
    matched = emitted = 0
    for screenshot, reviews in fixtures:
        result = pipeline.extract_reviews([io.BytesIO(screenshot)])
        texts = [candidate["text"].casefold() for candidate in result.get("candidates", [])]
        emitted += len(texts)
        for review in reviews:
            best = max(range(len(texts)), key=lambda i: SequenceMatcher(None, review.casefold(), texts[i]).ratio(), default=None)
            if best is not None and SequenceMatcher(None, review.casefold(), texts[best]).ratio() >= 0.9:
                matched += 1
                texts.pop(best)
    expected = sum(len(reviews) for _, reviews in fixtures)
    print(f"{pipeline.__name__}: matched {matched}/{expected}; emitted {emitted}; "
          f"precision {matched / emitted if emitted else 0:.3f}; recall {matched / expected:.3f}")
    return matched, emitted


def main():
    logging.basicConfig(level=logging.WARNING)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--baseline", type=Path)
    args = parser.parse_args()
    reviews = read_reviews()
    fixtures = [
        (render(reviews[i:i+2], dark=dark, low_resolution=low, dense=dense, tilt=tilt), reviews[i:i+2])
        for i in range(0, len(reviews), 2)
        for dark, low, dense, tilt in [(False, False, True, 0), (True, True, False, 0), (False, True, False, 2)]
    ]
    if args.baseline:
        spec = importlib.util.spec_from_file_location("baseline_ocr", args.baseline)
        baseline = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(baseline)
        measure(baseline, fixtures)
    matched, emitted = measure(ocr_pipeline, fixtures)
    assert matched >= 14 and 14 <= emitted <= 20, (matched, emitted)
    assert ocr_pipeline._is_noise_line("5 stars")
    assert not ocr_pipeline._is_noise_line("I would give this five stars...")
    assert ocr_pipeline.extract_reviews([])["error_code"] == "ocr_upload_limit"
    assert ocr_pipeline.extract_reviews([io.BytesIO(b"x" * (ocr_pipeline.MAX_BYTES + 1))])["error_code"] == "ocr_upload_limit"
    assert ocr_pipeline.extract_reviews([io.BytesIO(b"invalid")])["error_code"] == "reviews_unavailable"


if __name__ == "__main__":
    main()
