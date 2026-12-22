# DoseBuddy authentication setup

The production API is the Cloudflare Worker `dosebuddy`. It stores accounts and authentication state in the TiDB Cloud `dosebuddy` database through `@tidbcloud/serverless`. The frontend reads the public Google client ID from `/api/auth/config`. Never place credentials in this repository or the frontend.

| Binding | Purpose | Exposure |
| --- | --- | --- |
| `DATABASE_URL` | TiDB Cloud connection URL | Worker secret |
| `JWT_SECRET` | Signs access and refresh tokens | Worker secret |
| `OTP_HMAC_SECRET` | Hashes email codes and rate-limit identifiers | Worker secret |
| `GOOGLE_CLIENT_ID` | Audience for Google ID tokens | Public Worker variable |
| `EMAIL_PROVIDER` | `gmail` or `resend` | Public Worker variable |
| `GMAIL_SMTP_APP_PASSWORD` | Gmail SMTP authentication when Gmail is selected | Worker secret |
| `GMAIL_SMTP_USERNAME`, `EMAIL_FROM_ADDRESS` | Gmail sender identity | Public Worker variables |
| `EMAIL_PROVIDER_API_KEY` | Resend API authentication when Resend is selected | Worker secret |
| `ALLOWED_CORS_ORIGINS` | Exact allowed frontend origins | Public Worker variable |

The active Worker uses `DATABASE_URL` and `JWT_SECRET` secrets. `wrangler.jsonc` lists their names and public settings but contains no values. Enter secret values only through a masked Cloudflare prompt or private deployment workflow. Rotating `JWT_SECRET` invalidates existing sessions; use a new random value if restoring a database snapshot that could rewind account identities.

## Google and email flows

Configure the [Google Web client](https://developers.google.com/identity/gsi/web/guides/get-google-api-clientid) with the deployed frontend as an authorized JavaScript origin. The browser sends a Google ID token to the Worker; the Worker verifies its signature, issuer, audience, expiry, and verified email. Linking Google to an existing password account requires its current password and the same email address. An email match by itself does not link accounts.

For Gmail OTP delivery, the sender address must match `GMAIL_SMTP_USERNAME`; the App Password stays secret. Gmail delivery currently accepts ASCII recipient addresses. A confirmed send failure is reported rather than claiming that a code was sent. An uncertain send keeps the existing challenge usable without automatically sending a duplicate. Registration, verification, and password reset each use a purpose-specific OTP. Password reset invalidates prior sessions through `auth_version`.

## Validation

Run `npm run test:unit`, `npm run build`, and the Worker dry run before a release. Local MySQL integration checks use disposable loopback schemas through `scripts/migration/test-all-local.ps1`; they never use production credentials. Real TiDB write validation uses `scripts/migration/test-tidb-write-smoke.ps1`, which creates and removes a random disposable TiDB database and replaces email, Google, and push providers with in-memory test doubles.

The production Worker and browser must still be checked separately for email delivery, Google sign-in and linking, authenticated database writes, and notification provider acceptance. Never paste passwords, OTPs, tokens, or user records into an issue or chat. See [production recovery](scripts/migration/TIDB-PRODUCTION-RECOVERY.md) for snapshot restore limits.
