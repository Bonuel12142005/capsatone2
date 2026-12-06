# Billing foundation migration and rollback

> Historical Phase 1 schema notes. For current endpoint behavior, monthly-only
> purchase rules, quota failure behavior, and reviewer retention, use
> `RC_V8_BILLING_BACKEND.md` and `RC_V8_BILLING_ENTITLEMENTS.md`.

This phase adds storage for manual payment verification. It introduces no
billing routes, proof uploads, approval, entitlement activation, or quota
enforcement. The catalog contains three unavailable identities. Prices, quotas,
entitlements, and payment instructions remain unset.

## Install paths

- **Fresh SQL install**: Import `database/echotrace.sql` into a new empty
  MySQL database. Its billing section includes the same DDL and seed as the
  dated migrations.
- **Existing installation or PHP auto-bootstrap**: Apply the two dated SQL
  migrations explicitly in order, after the core schema exists. The request
  bootstrap does not apply billing migrations. Never import the full
  fresh-install SQL into an existing installation.
  1. `20261203_create_billing_foundation.sql`
  2. `20261203_seed_billing_plan_identities.sql`

Use an isolated MySQL 8.4 fixture to validate the change before seeking approval
for any deployment. Confirm the target schema, InnoDB support, check-constraint
enforcement, and the signed INT keys on `users.id` and `scan_history.id` before
applying the migration. Use UTC database sessions for billing timestamps.

DDL commits implicitly in MySQL. On a failed statement, keep the successful
prefix, diagnose the error, and compare any existing billing definitions to
the expected columns, checks, indexes, and foreign keys before retrying.
Rerunning the DDL skips correctly created tables and creates the missing ones.
It does not repair a conflicting table definition. Stop on schema drift and
review a forward-only corrective migration. The seed can be replayed without
overwriting existing catalog names or availability.

## Invariants and future application checks

- Preserve method reference namespaces across instruction revisions. The schema
  enforces reference uniqueness within a rail and receiving namespace.
- Quote and payment ownership is linked through billing accounts. A term
  derives its plan version from the source payment's intent, with one term
  allowed per payment. Future approval code must verify the payment and
  authorize and write the decision and term in a single locked transaction.
  The phase-one schema does not enforce approved status for term creation,
  prevent overlapping terms, or authorize reviewers.
- Financial rows are protected from cascading deletion. Legacy user and scan
  references may detach under existing deletion flows. Future billing services
  must deny access to detached accounts and handle retention and reviewer
  attribution explicitly.
- The proof table stores object metadata. A future upload service still needs
  private evidence storage, validation, access control, and backup coverage.

## Rollback

1. This phase has no live billing operations. On a future billing release,
   disable new quotes, submissions, and payment decisions using the approved
   billing write controls. Preserve read access needed for reconciliation.
2. Retain the billing tables, all financial and audit rows, and any private
   proof objects with their metadata and retention controls. Use no automatic
   down migration that removes or rewrites financial history.
3. Preserve already-approved terms and their expiration dates. When billing
   becomes active, roll back only to application code that continues
   enforcing those terms, or retain a compatible entitlement reader.
4. Reconcile pending submissions using recorded decisions and references before
   re-enabling billing writes. Repair schema issues through reviewed forward
   migrations.

## Disposable validation

From this worktree, run the fixture launcher with the path to a local MySQL
8.4 server executable. It creates a unique ignored fixture directory, starts
only a loopback test instance, and verifies the instance's port and datadir
before creating fixture schemas. On completion it stops its own process and
keeps the fixture files and logs for inspection.

```powershell
php -l tests/billing_foundation_mysql.php
.\tests\run_billing_foundation_mysql.ps1 -MySqlExecutable '<path-to-mysqld.exe>'
```
