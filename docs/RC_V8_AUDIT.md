> **Historical audit — superseded for current release decisions.** This document records earlier findings. References to echotrace.site describe the former configuration and must not be used for current deployment. The current canonical origin is https://echotrace.website. Refer to RC_V8_PREPRODUCTION_GATE.md for current release requirements.
# EchoTrace RC v8 audit and release handoff

RC v8 starts from local release commit `53f24292523c4a97a667ab66572b7915f6c554e7` on `release/google-extension-web-oauth-rc-20261202`. The exact deployed RC v7 artifact digest, active environment, Google Cloud registration, and schema were unavailable for comparison. Confirm release provenance and authenticated staging results before production approval.

## Google Sign-In

1. The popup asks its Manifest V3 worker to start. The worker generates a flow ID and separate proof, stores the proof and tab ID in Chrome session storage, and opens the bridge with the flow ID, proof hash, and runtime extension ID in the fragment.
2. The bridge clears that fragment and POSTs to `auth/google-extension-start` on its own HTTPS origin. The backend checks the exact origin, Web client and encryption configuration, and transaction inputs. It stores hashed state and browser binding, encrypts the PKCE verifier, and sends a Secure, HttpOnly, SameSite=None binding cookie.
3. The bridge checks the Google authorization host and path, exact callback, code response, form_post mode, and S256 challenge method before redirecting. The Web client callback is `https://echotrace.site/backend/api/index.php?route=auth/google-extension-callback`. The callback validates state and browser binding, exchanges the code with its original PKCE verifier, and validates Google's claims and nonce. Verify the provider's callback method in staging.
4. The backend returns a short-lived, one-time handoff via the fixed bridge. The worker checks the sender origin, bridge path, tab and flow, then POSTs the handoff and proof to `auth/google-extension-redeem`. The manifest allows external messaging from the exact EchoTrace site. Chrome supplies the current extension ID for routing. Existing session and OTP behavior handles the result.

The reported message comes from a bridge failure before the Google redirect. A local release transfer used `https://echotrace.website` in its environment example, while the manifest and worker use `https://echotrace.site`. This mismatch reproduces an HTTP 403 at start. The candidate aligns the example and distinguishes this outcome from rate limits and unavailability. Disabled or incomplete configuration and unavailable transaction storage can also produce the original error. The deployed trigger remains unconfirmed. A separate worker defect blocked new attempts after an expired flow when no terminal message arrived. RC v8 confines the in-memory lock to startup and observes expiration in session storage.

## Screenshot review pipeline

The authenticated PHP upload route validates and forwards images to Python OCR. Existing limits cover five images, 5 MB per image, 25 MB aggregate, JPEG/PNG/WebP, 8,000 pixels per edge, and 20 megapixels per image. Tesseract uses English plus Filipino when both packs exist and warns on English-only fallback. Extracted candidates are deduplicated and editable before submission to the existing classification and RAG flow.

RC v8 upscales small inputs, caps the longer edge at 2,400 pixels, normalizes contrast and dark backgrounds, conditionally corrects small tilt, and segments review cards using line geometry. When regular OCR yields no candidates, a denoised sparse-layout pass runs. The UI filters now recognize standalone star ratings and preserve review text mentioning stars or ending in an ellipsis.

## Dataset evaluation

The frozen classifier comparison reconstructed the original group-aware test split after deduplication. At threshold 0.727161, both builds produced the following results on 291 existing synthetic reviews.

| Positive class | Precision | Recall | F1 | Support |
| --- | ---: | ---: | ---: | ---: |
| Genuine | 96.48% | 100.00% | 98.21% | 137 |
| Fake | 100.00% | 96.75% | 98.35% | 154 |

Accuracy and macro F1 were both 98.28%. Both confusion matrices were `[[137, 0], [5, 149]]`, with actual labels on rows, predictions on columns, and class order genuine then fake. Model, vectorizer, and metadata SHA-256 values match across the builds. The text dataset is handcrafted and includes English, Tagalog, and Taglish. The available real-world CSVs are templates or collection metadata.

The OCR regression rendered six existing dataset reviews across nine two-review screenshots. The conditions were compact light layout, low-resolution dark layout, and low-resolution lightly rotated layout. A candidate counts as a match when the case-insensitive text similarity ratio is at least 0.90. Matching is one-to-one within each image.

| Build | Matched / expected | Emitted | Precision | Recall | F1 |
| --- | ---: | ---: | ---: | ---: | ---: |
| RC v7 source | 6 / 18 | 12 | 50.0% | 33.3% | 40.0% |
| RC v8 | 16 / 18 | 17 | 94.1% | 88.9% | 91.4% |

The OCR result covers six unique reviews repeated across three conditions. Labeled real storefront screenshots were unavailable. Two expected RC v8 reviews remained below the match threshold.

## Changes by file

| Files | Change |
| --- | --- |
| `.env.example` | Align the OAuth origin and document required server environment variables. |
| `backend/services/GoogleExtensionWebOAuthService.php`, `frontend/google-extension-auth.html`, `frontend/js/google-extension-auth.js` | Provide safe startup error codes and recovery guidance and update the bridge script cache key. |
| `chrome_extension/scripts/background.js` | Allow retries after the pending flow expires, with one launch or redemption in progress. |
| `python_ai/ocr_pipeline.py` | Improve resampling, contrast, small-angle deskew, UI filtering, and review segmentation. |
| `backend/models/ScanHistory.php` | Query completed status from report presence and order equally dated scans deterministically. |
| `frontend/index.html`, `frontend/css/style.css`, `frontend/js/app.js` | Improve landing readability and move scan history before charts. Show review totals, date, status, and the existing report action. Discard history cached for another account. |
| `tests/extension-google-auth-single-flight.test.js`, `tests/rc8_oauth_history.php`, `tests/rc8_frontend_smoke.js` | Cover worker retries, origin and tab checks, bridge startup, server-side browser binding, ownership, landing readability, and history rendering. |
| `tests/evaluate_rc8_classifier.py`, `tests/rc8_screenshot_ocr.py` | Reproduce the classifier and OCR comparisons and validate OCR input limits. |

`GET scan/history` adds nullable `scan_status`, with `completed` when the existing report is present. The query uses the authenticated user and existing scan, product, and report tables. The baselined OAuth transaction migration is `database/migrations/20261201_create_google_extension_oauth_transactions.sql`. RC v8 requires no additional migration.

## Deployment and rollback

1. Confirm the running RC v7 digests or archive hash and preserve the corresponding PHP, AI, and extension artifacts and environment configuration. Verify the RC v8 archive checksums.
2. Build the existing PHP and Python images from the RC v8 source and deploy to isolated staging. Confirm the OAuth transaction table, a reachable OCR service, and `eng` and `tgl` language data. Keep the existing upload limits and database service.
3. Stage the Web client ID and secret, canonical base64-encoded 32-byte encryption key, exact HTTPS origin and flag `GOOGLE_EXTENSION_WEB_FLOW_ENABLED` in backend environment variables. Register the exact callback URL on the Web client. A staging-only extension must use the staging host in its config, host permissions, and externally connectable matches. The production package targets `https://echotrace.site`.
4. Run a real Chrome sign-in including cancellation, retry, callback, and OTP if required. Run a two-user history/report check, screenshot-to-classification and RAG smoke, an admin smoke, and an extension scan. Resolve the pre-existing admin proxy test failure or record its disposition. Obtain explicit production approval.
5. Once approved, deploy pinned PHP and AI images using the current platform procedures. Keep database and volumes intact. Publish the matching extension package or use the site's generated extension download. Verify health and repeat the approved smoke checks.
6. To roll back, redeploy the recorded RC v7 images, restore the former extension package and environment if changed, and keep the database and volumes in place.

## Verification

- 16 Node regressions passed, covering the OAuth worker and bridge, extension review utilities and retry, scan results, and pasted-review parsing.
- Eight of nine focused PHP regressions passed. The admin retrain proxy test reports a missing `encodeURIComponent(jobId)` marker on both baseline and RC v8. The live admin dashboard was outside local verification.
- PHP lint passed for 103 files, JavaScript syntax checks passed, and Python compilation and the existing training-threshold check passed.
- The OCR regression ran Tesseract with bundled English and Filipino data. The fixture suite passed extraction, size-limit, and invalid-image checks.
- Two-user report isolation was tested using SQLite. Live Google consent, production MySQL, and a full deployed PHP-to-Python round trip require staging verification.

Use a clean checkout of the baseline commit to reproduce the benchmarks from this source tree. Point the commands at its `python_ai` directory.

```text
python tests/evaluate_rc8_classifier.py --baseline-models <baseline>/python_ai/models
python tests/rc8_screenshot_ocr.py --baseline <baseline>/python_ai/ocr_pipeline.py
php tests/rc8_oauth_history.php
node --test tests/extension-google-auth-single-flight.test.js
node tests/rc8_frontend_smoke.js
```

The browser test uses the existing Puppeteer dependency and the local Chrome binary named by `ECHOTRACE_CHROME_PATH`. The OCR test also requires Pillow, pytesseract, and the Tesseract executable.

Headless Chrome passed the landing and report-action render checks at 320 and 1440 pixels. A local smoke test also retrieved sources from the bundled RAG index.
