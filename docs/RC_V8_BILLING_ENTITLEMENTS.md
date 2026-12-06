# RC v8 subscription entitlements and scan quota

## Defaults and rollout

Billing writes still require `ECHOTRACE_BILLING_ENABLED=1`. No paid prices, quotas, payment methods, or paid-only feature policies are seeded. Free costs PHP 0 and includes 20 scans per UTC calendar month. When no valid monthly Free catalog version exists, entitlement resolution uses this explicit 20-scan monthly fallback; when a valid Free version exists, its configured monthly quota is used. Missing paid-plan configuration never grants unlimited scans. Apply the ordered billing migrations only to the explicitly selected schema. Web requests do not run billing migrations.

An operator can publish a Free quota through the available Free catalog identity and a monthly Free plan version with zero price and a monthly quota window. The existing schema also requires currency and an entitlement object on published versions. A zero scan limit disables new scans. The active Free identity/version cannot be disabled or retired. Keep approved plan versions immutable. Publish new versions for new paid terms, since approved terms reference the version associated with their payment. New subscriptions are monthly only; existing yearly rows and effective historical terms are preserved without conversion and are not eligible for new quotes or approvals.

Paid access requires an approved payment and a term whose start has arrived and whose effective end has not passed. Disabling new billing writes preserves approved terms and configured quotas. Pending payments and scheduled cancellations leave current access in place. The owner and authorized admins can schedule cancellation at the current paid term's existing end. The service refuses cancellation while a payment or prepaid future term requires reconciliation. At the effective UTC time, the account returns to Free. Earlier cancellation records remain authoritative. Refunds and payment reconciliation are manual operations.

## Scan quotas

The shared scan controller checks saved replays before reserving a slot. The service serializes reservations for each billing account and counts both active reservations and completed scans before allowing work. Successful scans consume usage in the same transaction as scan and report persistence. Failed scans release their lease. Five-minute leases fence stale workers. Each new reservation can reclaim up to 32 expired rows in the active window and 32 in other windows for that account. Idle accounts are reclaimed on their next metered request. A scan is authorized against its window when reserved, even if a successful scan finishes across a window or term boundary.

Monthly windows are UTC calendar months with the same bucket for monthly policies on the account. For example, monthly Free usage carries over when a paid monthly policy becomes effective in that calendar month. Term-based windows use original term bounds as the ledger key, even when cancellation shortens access. The quota response reports the window associated with the effective policy. Previously unmetered scans are not counted retroactively. Deleting scan history only clears the ledger's scan link. Usage and the consumed request ID remain.

## Feature gates and route coverage

Set `ECHOTRACE_BILLING_PAID_FEATURES` to a comma-separated list of approved paid-only feature keys. Leave it unset until policy is approved. A selected feature requires an effective paid term and a JSON boolean `true` for that key in the term's plan version. Omitting the key or using any other value denies access to that selected feature. Existing endpoints remain available when no paid-only policy selects them. An unknown key causes the feature-gated routes to return HTTP 503 until the configuration is corrected.

| Key | PHP operation |
| --- | --- |
| `marketplace_retrieval` | `POST scan/manual` storefront retrieval |
| `screenshot_ocr` | `POST scan/screenshot-ocr` extraction |
| `file_import` | `POST scan/uploaded-reviews` preview and full analysis |
| `rag_query` | `POST rag/query` |

Direct scans, pasted reviews, confirmed screenshots, marketplace results, and uploaded review analysis all reach the shared quota gate before AI analysis. Manual URL retrieval and upload parsing occur first because the replay identity depends on the extracted review set. They have their existing rate limits and can be gated separately. Pasted review analysis does not run an OCR or import operation even when the payload labels its source accordingly. Keep the AI upstream private and enforce its shared service key. Browser-side exports can be reproduced from report data and cannot be treated as a paid feature with this architecture. The standard scan still includes its existing automatic RAG explanation and synthesis. The `rag_query` feature controls interactive questions. Existing admin export and RAG maintenance authorization remain in place.

## API response examples

`GET billing/subscription` uses authentication to identify the user. Dates are UTC. A Free account with no approved quota policy receives the following response.

```json
{
  "success": true,
  "current": {"code":"free","display_name":"Free","starts_at":null,"expires_at":null},
  "scheduled": null,
  "pending_changes": [],
  "quota": {"starts_at":null,"ends_at":null,"limit":null,"used":0,"reserved":0,"remaining":null}
}
```

For a metered account the quota fields include window bounds, integer limit, committed usage, live reservations, and slots currently available. `scheduled` reports the next approved effective term when present, and `pending_changes` includes open payment-related changes and cancellations. An exhausted scan returns HTTP 429 with this response.

```json
{"success":false,"error_code":"scan_quota_exhausted","error":"Scan quota is exhausted for the current window."}
```

A duplicate in-flight request or a consumed request whose historical report is unavailable returns HTTP 409. A denied paid-only feature returns HTTP 403 with `subscription_feature_unavailable`.

## Verification

Run the existing PowerShell billing fixture with `-Suite backend` and a local MySQL 8.4 executable. It uses independent loopback PHP workers, a loopback mock AI, and a freshly initialized fixture database. The history-removal assertion checks the schema's `ON DELETE SET NULL` rule and reproduces the missing-link state with fixture updates.
