# EchoTrace RC v8 pre-production gate

**Decision ? NO-GO.** The local candidate passed the checks below. The running PHP and AI image digests, deployed model files, current OAuth settings, and a signed-in Chrome round trip remain unverified. Production was read only through public HTTPS probes and an unsuccessful SSH attempt.

## OAuth and canonical domain

The intended canonical origin is `https://echotrace.website`. Public HTTPS returned 200 for the landing page and bridge, and 405 for a HEAD request to the POST-only callback. The served bridge validates its origin-relative callback, form_post mode, and S256 PKCE. The old `echotrace.site` hostname did not resolve during the probe.

Commit `37aea08` inherited `.site` from the production extension configuration in `37bb5e5`. The website OAuth bridge introduced in `53f2429` centralized that same origin without changing the hostname. The gate fixes the backend default and environment example, the worker config, popup fallback, and all three manifest match locations. It also replaces the bundled static ZIP, which contained an old localhost build. The prior audit is retained as a historical record.

The exact redirect URI to verify on the Google Web application client is:

```
https://echotrace.website/backend/api/index.php?route=auth/google-extension-callback
```

The flow uses `chrome.runtime.id` to address the initiating installation. The manifest has no fixed ID key. The ID is neither the Google redirect URI nor an authentication factor. Local tests verify flow binding to the initiating extension and tab, exact origin matching, and rejection of the old origin. State, browser-binding cookie, nonce, encrypted PKCE verifier, and one-time handoff controls remain in place.

A prior production audit reported missing feature flag, Web client secret, and 32-byte base64 encryption key. That inventory concerns the former deployment and cannot establish current settings. Verify current configuration through presence-only checks and check the actual installed extension ID in Chrome. Verify the exact callback registration in Google Cloud, the effective backend origin and rate-limit storage, and the existing transaction table before a real staging sign-in. Keep any secret values out of release evidence.

## Admin retrain regression

`tests/admin_retrain_proxy_test.php:9` failed on `53f2429` and `37aea08` with `frontend marker missing: encodeURIComponent(jobId)`. Both versions encoded `job.job_id`, and both lacked the following assertions' required `Interrupted` and timeout handling. The behavior predates RC v8. The gate now captures the initial job ID for polling, stops polling after the configured maximum server runtime plus one minute, and explicitly handles an interrupted job. The original PHP contract test passes unchanged.

## Baseline and OCR

Strict host-key checking was enabled for a read-only SSH Docker inspection of the documented production host. The connection timed out before authentication. Historical reports contain different PHP image IDs and an AI tag, so none can be presented as the currently deployed RC v7 digest. Before release, an authorized operator should record both running container image IDs, immutable registry digests where present, revision labels and source provenance. Compare the *running* model, vectorizer and metadata hashes with the following evaluated source hashes. Confirm the running threshold independently of image hash, since deployments may mount artifacts.

| Artifact | SHA-256 |
| --- | --- |
| fake_review_model.pkl | 6ff770b6c0cecee22879b37e30dfad321adfb701a106b2589452085ee78856da |
| tfidf_vectorizer.pkl | 86bee622b8466251aff73950501869500cec85648e4556e9378bc06e66e7ba09 |
| model_metadata.json | 89d83ecda95a737f44adbfebb8bbb64a12d705f5e8527fcea5e0b5d18ed38bd1 |

Local RC v7 source and RC v8 artifacts match. Threshold is 0.727161. Both classifier runs on 291 held-out synthetic reviews returned fake precision 100%, recall 96.75%, F1 98.35%, and confusion matrix `[[137, 0], [5, 149]]` (genuine, fake).

The unchanged OCR benchmark uses nine rendered screenshots and 18 expected review instances. An unmatched output is counted as a false extraction for this benchmark, including text below the 0.90 matching threshold.

| Build | Matched | Missed | False extractions | Precision | Recall | F1 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| RC v7 source | 6 | 12 | 6 | 50.0% | 33.3% | 40.0% |
| RC v8 | 16 | 2 | 1 | 94.1% | 88.9% | 91.4% |

The available benchmark contains rendered cards using existing EchoTrace text. A labeled real-storefront screenshot set was unavailable. Real storefront accuracy remains unmeasured.

## Recent Scans and archives

The existing routes authenticate the caller and pass the authenticated user ID to the scan/report lookup. The two-user SQLite test checks persistence across database reopen, history isolation, owner report access, denial across users, and empty history. Chrome verifies both layouts and the dashboard error, retry, and empty states. Production MySQL and signed-in HTTP acceptance remain staging gates.

Both original 37aea08 ZIPs passed the checksum and CRC checks. The original server archive includes a development bootstrap SQL file with demo account hashes and local account setup helpers. The gate server archive excludes those files and retains tracked migrations. Both new ZIPs are built from the gate commit, with the canonical Chrome package also embedded in the server artifact. Release checks include archive paths, CRCs, expected Git content, runtime env files, known credential formats, and dump signatures. The accompanying SHA-256 file identifies the gate packages.

## Deployment and non-destructive rollback

1. Record the actual running PHP and AI image IDs and registry digests, deployment revision, current approved runtime settings, and matching extension package. Preserve those rollback artifacts. Verify the new ZIP checksums and compare the running model files against this report.
2. Validate the candidate in isolated staging. Configure the exact HTTPS origin and Web client callback, verify the already-required transaction migration, confirm English and Filipino OCR data, and test consent, cancellation, retry, OTP if prompted, and extension scanning. Test two authenticated accounts, confirm screenshot-to-report persistence, and smoke-test the admin and RAG paths.
3. After explicit approval, roll out pinned application images and publish the matching extension through the existing release channel. Keep the database and volumes attached. Apply no RC v8 schema change. Confirm that the running application and installed extension agree on canonical origin and callback.
4. On failure, restore the recorded PHP and AI images, matching extension package, and previous authorized application configuration through the same deployment procedure. Preserve database contents, table definitions and volumes. Repeat health, login and report checks using the restored release.
