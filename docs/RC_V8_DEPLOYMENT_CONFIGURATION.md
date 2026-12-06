# RC v8 deployment configuration note

## Current production OAuth configuration finding

The production host environment file contains the required OAuth settings, but the active PHP container does not receive all of them.

The active Compose PHP service currently declares `GOOGLE_CLIENT_ID`, `GOOGLE_EXTENSION_CLIENT_ID`, and `GOOGLE_ALLOWED_CLIENT_IDS`. It does not declare these four required variables:

- `GOOGLE_EXTENSION_WEB_FLOW_ENABLED`
- `GOOGLE_CLIENT_SECRET`
- `ECHOTRACE_GOOGLE_OAUTH_ENCRYPTION_KEY`
- `ECHOTRACE_GOOGLE_EXTENSION_OAUTH_ORIGIN`

The host `echotrace.env` is used as a Compose interpolation source. Its presence alone does not inject every variable into the PHP container.

## Required deployment-side correction

In the PHP service `environment:` mapping of the deployment Compose configuration, explicitly map the four variables from the deployment environment, using the existing Compose interpolation convention:

- `GOOGLE_EXTENSION_WEB_FLOW_ENABLED: ${GOOGLE_EXTENSION_WEB_FLOW_ENABLED}`
- `GOOGLE_CLIENT_SECRET: ${GOOGLE_CLIENT_SECRET}`
- `ECHOTRACE_GOOGLE_OAUTH_ENCRYPTION_KEY: ${ECHOTRACE_GOOGLE_OAUTH_ENCRYPTION_KEY}`
- `ECHOTRACE_GOOGLE_EXTENSION_OAUTH_ORIGIN: ${ECHOTRACE_GOOGLE_EXTENSION_OAUTH_ORIGIN}`

Do not put secret values in this file, a Dockerfile, a ZIP, source control, or release evidence.

## Validation required before deployment

1. Review the actual deployment Compose files and confirm the PHP service receives all four variables.
2. Validate Compose configuration without applying it.
3. Verify variable presence inside an isolated staging PHP container using presence-only checks.
4. Verify the effective OAuth configuration and complete a real staging Chrome sign-in.
5. Obtain explicit production approval before any production change.

This note documents the required correction. It does not mean the production Compose configuration has been patched or validated.

No production containers, images, database, volumes, or secrets were changed as part of this documentation update.

## API session policy

The dashboard sends JWT Bearer credentials. Explicit Authorization takes
precedence over a legacy session cookie, including when the supplied header
is invalid. Cookie-based API reads remain supported. For cookie-authenticated
writes, the API requires an exact nonempty Origin from
`ECHOTRACE_ALLOWED_ORIGINS`. An absent or opaque Origin is rejected, and
SameSite alone is not the write authorization check. Configure the exact
website origin, including the port when applicable. Logout uses POST and
requires a trusted Origin when clearing a supplied session cookie.

Session cookies retain HttpOnly and SameSite=Lax. Set
`ECHOTRACE_COOKIE_SECURE=1` for HTTPS deployment. The separate Google OAuth
callback cookie and its state/binding checks are independent of API session
authentication.
