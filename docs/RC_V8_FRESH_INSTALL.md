# RC v8 fresh install and server configuration

Create and select a new dedicated MySQL database and import the sanitized
`database/echotrace.sql`. The import creates application settings and an empty
users table. Never import the fresh schema or run first-admin setup against an
existing production database. Existing installations keep their administrator
accounts. Former default test credentials must never be reused.

While the fresh site is still private, initialize its PHP schema and apply the
applicable versioned migrations to that fresh database. After the PHP bootstrap
creates the OTP challenge table, apply the repeat-safe OTP migration with
`ECHOTRACE_APPLY_OTP_MIGRATION=1 php database/migrations/20261124_add_otp_purpose.php <database-name>`.
The PHP migration checks the selected schema, adds a missing column or index
independently, and rejects incompatible definitions. The matching SQL file is
also repeat-safe. Apply
`database/migrations/20261201_create_google_extension_oauth_transactions.sql`
before enabling the Google Extension Web OAuth flow. Configure the
installation's own JWT and mail settings before enabling public signup.

Before opening public registration, configure the new database connection and
run `php backend/cli/provision_initial_admin.php` from a trusted terminal. Supply
`ECHOTRACE_INITIAL_ADMIN_USERNAME`, `ECHOTRACE_INITIAL_ADMIN_EMAIL`, and
`ECHOTRACE_INITIAL_ADMIN_PASSWORD` in that process environment. Generate a
unique random password of 20 to 72 bytes. Inject it through a trusted secret
manager or masked terminal input. Keep it out of arguments, history, logs, and
deployment manifests. Clear the temporary environment afterward.

Keep `initial_admin_provisioning` with the user data in backups and restores.
Deleting users alone leaves setup closed. A reset or restore that loses both
users and the completion marker can make setup eligible again.

The Docker PHP service starts the PHP router with `frontend/` as document root.
Apache must enable mod_rewrite and the appropriate AllowOverride settings to
honor the packaged .htaccess. Serve PHP through its PHP handler, and use the
site relative backend/api/index.php endpoint or the existing api alias.

A reverse-proxy-only Nginx edge can forward requests to the PHP router. Keep
the application source, backups, database files, and environment files off any
Nginx static document root or alias. If Nginx serves files itself, use
`frontend/` as its public root, proxy only the exact
`/backend/api/index.php` API path to the application, and deny other backend
paths, dot paths, and PHP source. Preserve the query string. Do not publish a
generic PHP/FastCGI location for the project root. Validate the effective
Nginx configuration before deployment. The optional staging/production edge
configuration is outside this source package.

Release validation must inspect ZIP entries and Docker context independently.
The full source ZIP contains the fresh-install schema and CLI. The runtime
Docker image automatically initializes an empty schema through the PHP API
bootstrap and includes the CLI and service. Retain the database and provisioning
marker when rolling back application images.

After separate release approval, build PHP and AI images from the reviewed
package and stage their exact digests. Save the running image IDs and immutable
registry digests, matching extension package, and approved configuration as
rollback inputs. Roll out the pinned application images through the existing
platform procedure with database and volumes attached. On rollback, restore the
recorded image digests, extension package, and prior approved application
configuration. Retain database contents and schema. Run no fresh-install step
during an upgrade or rollback.
