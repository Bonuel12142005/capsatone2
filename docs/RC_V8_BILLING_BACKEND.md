# RC v8 manual billing backend

Billing transactions are disabled unless `ECHOTRACE_BILLING_ENABLED=1`. Admin
catalog configuration remains available while that switch is off. The
foundation seeds unavailable catalog identities only. The release adds no
paid prices, payment instructions, or credentials. Free remains PHP 0 and has an
explicit 20-scan UTC calendar-month quota, including when no Free catalog version
is configured. Paid plans remain unchanged and billing remains disabled by default.
See the entitlements guide for subscription quota and feature enforcement.

## Migration and configuration

Fresh installations using the SQL schema already have the billing tables.
The explicit PHP migration entry point uses the existing database
connection configuration without running the application bootstrap
migrations. It acquires a per-schema MySQL advisory lock and executes the
versioned foundation, identity seed, and reviewer/audit retention migrations
in order. Web requests never run
billing DDL. The operator must explicitly configure the intended database
host and name, set `ECHOTRACE_APPLY_BILLING_MIGRATIONS=1`, and pass the exact
schema name to `php backend/cli/migrate_billing.php <schema-name>`.
MySQL DDL commits implicitly. See the foundation guide before retrying a
partial migration. The PHP Dockerfile packages the required migrations
and builds GD with JPEG and PNG support. A Docker image build is a separate
verification step.

Configure `ECHOTRACE_BILLING_PROOF_DIR` as an existing service-private,
persistent directory outside the entire application tree and any public
root or alias. Restrict access to the PHP service identity. Ensure the
environment and proxy allowlist match the website origin. The billing API
refuses cross-origin mutations and requires Origin for cookie-authenticated
writes. Configure PHP for at least 2 MiB uploads and 3 MiB requests, and
allow the same billing request size at the proxy.

## Routes

Use the usual `/backend/api/index.php?route=...` URL. All routes require
authentication; admin routes also require the current database admin role.

| Method | Route | Inputs and behavior |
| --- | --- | --- |
| GET | billing/plans | Available paid versions and available payment method IDs. Disabled billing returns an empty catalog. |
| POST | billing/quote | JSON with plan_version_id and payment_method_id. Server issues amount_minor as a decimal string, currency, instructions, and a 30-minute UTC expiry. |
| POST | billing/submit | Multipart intent_id, payment_method_id, amount_minor, currency, reference, and proof. Returns pending on success. |
| GET | billing/subscription | Effective term or Free, scheduled term, quota, cancellation eligibility and recent change history. Dates are UTC. |
| POST | billing/cancel | Schedule cancellation at the end of the caller's paid term. |
| GET | billing/payments | Owner-only history, up to 50 rows. Optional before cursor is the last payment ID. |
| GET | billing/proof | id is the payment ID. Owner-only attachment. |
| GET | admin/billing/payments | Pending queue by default. Filter with status=pending, approved, rejected or all. Optional before cursor. |
| GET | admin/billing/overview | Subscriber page, catalog policies, payment counts and recorded monthly approved revenue by currency. Optional subscriber before cursor. |
| POST | admin/billing/plan | Create/edit identity, publish a monthly version, or retire a monthly version. |
| POST | admin/billing/cancel | Schedule term-end cancellation for an account_id with a reason. |
| GET | admin/billing/proof | id is the payment ID. Admin attachment. |
| POST | admin/billing/decision | JSON payment_id, decision approve or reject, and reason for rejection. Approval requires verified=true and independently verified verified_reference, verified_amount_minor, verified_currency, and verified_payment_method_id. |

Disable writes during rollback or reconciliation with
`ECHOTRACE_BILLING_ENABLED=0`. Existing terms, proofs, and history remain
readable. Preserve billing storage and the database during rollback.

## Review and operations

Reviewers must confirm the transfer through a trusted receiving-account
record. An uploaded screenshot alone is insufficient. References are ASCII,
case-folded, trimmed at the edges, and limited to letters, digits, and
hyphens. Internal separators are preserved. Validate that format and the
receiving-account namespace with the actual provider before launch.

Treat available plan versions and payment method revisions as immutable
once quoted. First paid terms start at approval and renewals or tier changes
start at the current term's end. One pending payment and one scheduled term
per account are allowed by the application. Expired terms resolve to Free.
A pending renewal leaves current access unchanged. There are no proration,
refund, or payment-provider integration workflows.

Proofs are decoded, re-encoded and stored under random private filenames.
Unique payment-intent, normalized-reference, proof-version, and proof-object
constraints prevent duplicate rows for the same submitted payment. Reads
verify the recorded size and SHA-256. A database commit with an
uncertain outcome can leave an unreferenced file. Reconcile those files
against the database before any disposal, rather than deleting on an
ambiguous commit. Review storage retention, protection, quotas, and
backup together before enabling uploads. Notification failures are logged
after commit and do not reverse approval. There is no automatic notification
retry in this phase.

## History retention and enforcement limits

Payment decisions, subscription terms, proof metadata, and audit events are
retained by the service workflows. This application-level append-only
behavior is not database-enforced immutability: a database principal with
sufficient direct write privileges can still alter or remove rows. The
reviewer and audit-actor foreign keys declare `ON DELETE RESTRICT`, and the
admin deletion handler blocks referenced accounts, but this documentation
does not establish that a deployment has applied or verified those
constraints. Verify the intended schema through a separately authorized
database change and inspect its foreign keys before claiming database-level
protection. Use a dedicated least-privilege runtime database principal,
separate migration credentials, and restrict access to the private proof
directory and its backups.

## Catalog management, cancellation and reporting

This update uses the existing 12 billing tables and introduces no migration.
When the foundation has not been installed, use the existing explicit
migration command documented above on the intended schema after review.

- Initial RC v8 supports monthly subscriptions only. Yearly fields and
  previously stored yearly terms remain historical and are not converted;
  yearly versions are excluded from customer catalogs and cannot be quoted,
  submitted, published, or newly activated. The seeded catalog has no paid
  prices, quotas or payment instructions. Free costs PHP 0. An authorized
  admin can create or rename identities, toggle their availability, and
  publish or retire monthly versions. New paid monthly versions require an
  explicitly entered, approved PHP amount between 20.00 and 50.00. New
  quotes use only the configured database price. The Free version uses PHP 0
  and a monthly quota when configured; scans fail closed with a configuration
  error until a valid Free monthly quota exists.
- Publishing appends a version and retires earlier versions for that
  period. Quoted prices and already-approved terms keep their original
  version. Retiring a plan blocks new quotes and does not cancel existing
  access. Reconcile any outstanding quotations before changing commercial
  policy. Review and configure the GCash and bank transfer instructions
  separately. No receiving account or paid-access configuration is seeded.
- Owners and admins can schedule cancellation at a paid term's existing
  end. The operation keeps paid access until then. Any pending payment or
  prepaid future term must be reconciled first. Administrators supply a
  reason that is written to the audit log. Payment, cancellation and decision
  operations remain disabled by default. Plan identity and version configuration
  are separately admin-authorized and audited, without activating payments.
- Subscriber pagination lists accounts with a billing record, including
  those back on Free. Payment history can be filtered by decision status.
  Monthly revenue groups cleared, approved payments by approval date and
  currency. Pending and rejected payments contribute only to status counts.
- The payment proof remains private. Users receive their own payment
  references and history. Admins can verify a payment against the
  receiving-account record and see the reviewer identifier and decision time.
- Sanitized proof content is globally unique by SHA-256. The additive
  `20261205_unique_billing_proof_sha256.sql` migration is preceded by a
  duplicate-hash preflight; if legacy duplicates exist, migration stops before
  changing billing records or proof files. Review those records manually before
  retrying. Concurrent submissions of identical content are rejected by the
  database unique index.

To run the disposable regression suites on Windows, use an installed
MySQL 8.4 binary (the launcher uses a fresh OS temporary directory and
loopback-only listeners):

```powershell
.\tests\run_billing_foundation_mysql.ps1 -Suite foundation -MySqlExecutable <path-to-mysqld.exe>
.\tests\run_billing_foundation_mysql.ps1 -Suite backend -MySqlExecutable <path-to-mysqld.exe>
.\tests\run_billing_foundation_mysql.ps1 -Suite ui -MySqlExecutable <path-to-mysqld.exe>
```

The UI suite also requires local Chrome and the project's Puppeteer
dependency. It uses a disposable browser profile.

