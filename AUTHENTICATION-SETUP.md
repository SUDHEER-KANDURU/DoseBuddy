# DoseBuddy authentication setup

This guide describes the bindings read by the current source. It does not contain credentials. The authentication migration is **not** run by `npm install`, `wrangler dev`, or deployment. Follow `scripts/migration/AUTHENTICATION-UPGRADE.md` for backup, target verification, migration review, and post-verification. Do not rerun the completed streak-history migration.

## Exact configuration inventory

| Exact name / setting | Purpose | Needed for | Exposure | Obtain from / configure at | Safe example |
|---|---|---|---|---|---|
| `HYPERDRIVE` | MySQL connection binding | All database-backed API routes | Worker binding; DB credentials stay private | Existing `wrangler.jsonc` Hyperdrive binding; verify its target before any production operation | Existing binding ID, never a connection password |
| `JWT_SECRET` | Signs DoseBuddy access and refresh tokens | All authenticated routes | **Secret**, Worker only | Generate a unique random value; Cloudflare Worker secret | `REPLACE_WITH_RANDOM_32_BYTES_OR_MORE` |
| `OTP_HMAC_SECRET` | HMACs OTPs, registration tickets, and rate-limit identifiers | Email registration, verification, reset | **Secret**, Worker only | Generate a *different* random value; Cloudflare Worker secret | `REPLACE_WITH_DIFFERENT_RANDOM_VALUE` |
| `GOOGLE_CLIENT_ID` | Google Web OAuth client audience; `/api/auth/config` supplies same ID to browser | Continue with Google and account linking | **Public**, Worker variable | Google Cloud Console > Google Auth Platform > Clients; Worker variable | `1234567890-example.apps.googleusercontent.com` |
| `EMAIL_PROVIDER_API_KEY` | Authenticates Worker calls to Resend Emails API | Email OTP registration, verification, reset | **Secret**, Worker only | Resend > API Keys; Worker secret | `REPLACE_WITH_RESEND_SENDING_KEY` |
| `EMAIL_PROVIDER` | Chooses `resend` or `gmail`; absent defaults to Resend | Email OTP registration, verification, reset | Public Worker variable | Set only for a reviewed provider change | `resend` |
| `EMAIL_FROM_ADDRESS` | From header for OTP email | Email OTP registration, verification, reset | Public configuration; Worker variable | Address under a Resend domain verified for sending | `DoseBuddy <no-reply@example.com>` |
| `GMAIL_SMTP_USERNAME` | Gmail SMTP login, only when `EMAIL_PROVIDER=gmail` | Gmail OTP delivery | Public Worker variable | Gmail account used for sending | `sender@gmail.com` |
| `GMAIL_SMTP_APP_PASSWORD` | Gmail SMTP AUTH LOGIN, only when `EMAIL_PROVIDER=gmail` | Gmail OTP delivery | **Secret**, Worker only | Google App Password, entered privately | Never put the actual value in a tracked file |
| `ALLOWED_CORS_ORIGINS` | Comma-separated exact browser origins allowed by API | Browser calls across frontend/API origins | Public Worker variable | `wrangler.jsonc` `vars` (production default already set) | `https://dosebuddy-frontend.dosebuddy-health.workers.dev` |
| `window.APP_CONFIG.apiBaseUrl` / `apiBase` | Frontend API origin/base path | All frontend API calls | Public frontend JavaScript | `DoseBuddy_frontend/index.html`; local host selects `http://127.0.0.1:8787`, deployed host selects production API | `https://dosebuddy.dosebuddy-health.workers.dev/api` |
| Frontend origin | Google authorized JavaScript origin and API CORS allowlist | Google button and browser API calls | Public provider/Worker setting | Google Cloud Console and `ALLOWED_CORS_ORIGINS` | `https://dosebuddy-frontend.dosebuddy-health.workers.dev` |

The Google client ID is intentionally returned by `/api/auth/config`. The Resend, Gmail App Password, JWT, and OTP secrets must never appear there or in frontend code. The current Google Identity Services callback posts an ID token to `/api/auth/google`; it uses **no Google client secret and no redirect URI**. Configure authorized **JavaScript origins**, not an API callback URL. The Google `sub` identifies returning Google accounts; an email match alone never links accounts.

Existing non-authentication integrations in `Env` are optional for this upgrade: `VAPID_PUBLIC_KEY` (public), `VAPID_PRIVATE_KEY` (secret), `VAPID_EMAIL` (public contact) for push; `GOOGLE_PLACES_API_KEY` (secret) for Places; `GROQ_API_KEY` and `GEMINI_API_KEY` (secrets) plus optional public `GROQ_MODEL` and `GEMINI_MODEL` for AI. Keep any existing configured values; do not create dummy production credentials. `TEST_DB_FACTORY`, `TEST_GOOGLE_VERIFIER`, and `TEST_EMAIL_SENDER` are injected by tests only and must never be configured in Cloudflare.

## Obtain the two external services

1. In [Google Cloud Console, Google Auth Platform > Clients](https://console.cloud.google.com/auth/clients), select the DoseBuddy project and create a **Web application** OAuth client. Complete the [Branding/consent-screen setup](https://console.cloud.google.com/auth/branding) and the required Audience configuration. Under **Authorized JavaScript origins**, add `https://dosebuddy-frontend.dosebuddy-health.workers.dev`. For local browser tests also add `http://127.0.0.1:8788` and `http://localhost:8788` if those exact origins are used. Copy the **Client ID** into `GOOGLE_CLIENT_ID` on the backend. Do not place a Google client secret in this app. Google's [setup guide](https://developers.google.com/identity/gsi/web/guides/get-google-api-clientid) explains the Web client and origin rules.
2. In [Resend Domains](https://resend.com/domains), add a domain you control for sending, put the DNS records Resend displays into that domain's DNS settings, and wait until Resend shows sending as verified. Choose a sender on that domain, such as `DoseBuddy <no-reply@your-verified-domain.example>`, for `EMAIL_FROM_ADDRESS`. In [Resend API Keys](https://resend.com/api-keys), create a key with **Sending access**, restricted to that domain where available, and put it in `EMAIL_PROVIDER_API_KEY`. Resend's [key-permissions guide](https://resend.com/changelog/new-api-key-permissions) describes the restricted key. Verify an email arrives in a controlled inbox before release.

## Local configuration and safe checks

From the Desktop DoseBuddy repository:

```powershell
Copy-Item '.env.example' '.dev.vars'
# Edit .dev.vars locally; replace all placeholders. Never paste keys into chat.
Test-Path '.dev.vars'
npm ci
npm run test:unit
npm run build
npm run test:workerd
npx wrangler deploy --dry-run
& '.\scripts\migration\test-auth-local.ps1'
```

The last script uses a newly created **localhost-only disposable** MySQL schema and mocked Google/Resend providers. It prompts for the local DB password and deletes the schema afterward. It does not prove real Google login or real email delivery. `.env.example` is a template; Wrangler reads `.dev.vars` locally. Do not use both `.dev.vars` and `.env` for the same local Worker session.

### Gmail SMTP verification and provider choice

The Worker supports `EMAIL_PROVIDER=gmail` explicitly. With no setting, or with `EMAIL_PROVIDER=resend`, the existing Resend path stays active. Gmail uses Cloudflare's native sockets to connect to `smtp.gmail.com:465` with implicit TLS and validated certificates, then AUTH LOGIN. `GMAIL_SMTP_USERNAME` and `EMAIL_FROM_ADDRESS` are public Worker variables; the sender address must match the Gmail login address. `GMAIL_SMTP_APP_PASSWORD` belongs only in a Worker secret or an ignored local `.dev.vars`, entered privately. Resend remains available with its own `EMAIL_PROVIDER_API_KEY` secret. Never put either provider credential in Git, chat, or the frontend.

The Gmail transport currently accepts ASCII email addresses only; it does not claim SMTPUTF8 support. Each SMTP submission has a shared 30-second deadline. If Gmail's final DATA response is lost, DoseBuddy does not retry or switch providers, and the existing OTP remains verifiable until its normal five-minute expiry. A confirmed rejection invalidates that OTP. The existing 60-second resend cooldown still applies.

A controlled local DoseBuddy registration check on 2026-12-16 sent one Gmail OTP to an approved inbox, confirmed arrival, verified the code, created the account in a disposable MySQL schema, and completed password login. The schema was removed. Resend, recovery, and long-term Gmail reliability were not verified by that live check. Do not use production accounts or the production Hyperdrive binding for further local tests.

For browser testing, start the backend locally on port 8787 and the frontend locally on port 8788. The frontend selects the local API automatically when its hostname is `localhost` or `127.0.0.1`. Set `ALLOWED_CORS_ORIGINS` in local `.dev.vars` to include the exact frontend origin. **First point local `HYPERDRIVE` at a disposable development database.** The checked-in binding references production; never run `wrangler dev --remote` or a write-capable local session against it. Cloudflare supports a local-only `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE` connection string for an isolated database; see [Hyperdrive local development](https://developers.cloudflare.com/hyperdrive/configuration/local-development/). Once that isolated connection is verified, use:

```powershell
npx wrangler dev --port 8787
# In another terminal, from DoseBuddy_frontend:
npx wrangler dev --port 8788
```

Never put a real database connection string in `wrangler.jsonc` or a tracked file. The frontend URL is selected in `index.html`; the Worker CORS origin is selected by `ALLOWED_CORS_ORIGINS`. Both are public configuration, not credentials.

## Cloudflare setup for a later approved release

1. In Cloudflare **Workers & Pages > dosebuddy > Settings > Bindings**, verify `HYPERDRIVE` points to the intended production database. The committed `wrangler.jsonc` binds ID `18124332f92a4a538050187dc00e8a84`; verify the actual target, not only the ID.
2. In **Workers & Pages > dosebuddy > Settings > Variables and Secrets**, verify Worker secrets `JWT_SECRET`, `OTP_HMAC_SECRET`, and `GMAIL_SMTP_APP_PASSWORD`. For the reviewed Gmail release, the public `wrangler.jsonc` variables must be `EMAIL_PROVIDER=gmail`, `EMAIL_FROM_ADDRESS=dosebuddy.health@gmail.com`, and `GMAIL_SMTP_USERNAME=dosebuddy.health@gmail.com`. Keep the approved public `GOOGLE_CLIENT_ID` binding and the exact `ALLOWED_CORS_ORIGINS` frontend origin. The current source pins the three public Gmail settings in `wrangler.jsonc`; it never contains the App Password.
3. Keep deployment configuration and dashboard variables synchronized. A later Wrangler deploy may replace dashboard-only plain variables. Verify the active version's binding names after deployment. Resend remains an alternative only when `EMAIL_PROVIDER=resend` (or unset), a valid `EMAIL_PROVIDER_API_KEY` secret, and an approved sender address are all configured. Do not switch providers silently after an uncertain send.
4. For a later approved secret change, enter the value only through the Cloudflare dashboard's masked Secret field or a Wrangler masked prompt. **Do not run `wrangler secret put` during this preparation task:** it immediately creates and deploys a new Worker version. `wrangler versions secret put` stages a version without deploying it. See [Cloudflare secrets](https://developers.cloudflare.com/workers/configuration/secrets/) and [Wrangler commands](https://developers.cloudflare.com/workers/wrangler/commands/workers/).
5. Review `scripts/migration/AUTHENTICATION-UPGRADE.md`; take a fresh backup, test a restore, run the read-only preflight, obtain separate approval for the checksum-registered **authentication** migration, run it on the verified target, and run its read-only post-verification. Do not apply it merely because local tests pass. The already completed streak-history migration is separate.
6. After schema and configuration are verified, deploy the backend Worker through a separately approved release. Confirm `/api/auth/config` returns the intended Client ID and no private values. Use controlled test accounts to check production Google login, email registration/OTP, password reset, existing-user login and email verification, Google linking with password, logout across devices, and API CORS. Check desktop and mobile. The local Gmail OTP success does not verify production delivery.

## Security and release gate

OTP values are random six-digit codes, stored as HMACs using `OTP_HMAC_SECRET`, expire in five minutes, and have five attempts. Requests are limited by hashed email and IP per hour plus a 60-second resend cooldown. Existing registration addresses receive an explicit 409 response; this reveals account existence by user request. Unknown password-reset addresses retain a generic response. Rate-limited requests return 429, and confirmed send failures return 503 rather than claiming a code was sent. An uncertain send keeps its challenge usable without retrying automatically. Google ID tokens are checked server-side for signature, issuer, audience, expiry, and verified email. Account linking requires the existing password. Password reset requires a valid RESET code, then increments `auth_version` to invalidate prior sessions on all devices. SQL values are parameterized. Inspect provider logs privately when troubleshooting delivery.

The existing frontend stores bearer tokens in `localStorage`. An XSS flaw could expose those tokens; HttpOnly cookies would require a separate session/CSRF redesign. The API now returns CORS approval only for exact configured origins; CORS is a browser boundary and does not replace authentication or ownership checks. Missing configuration for the selected email provider returns a safe 503 before sending; missing Google ID disables the button. Validate all required configuration before release.

**NO-GO until:** the authentication migration is separately approved and post-verified on production, the selected provider's public variables and private secret are verified in the active Worker version, and controlled production email/Google/session checks pass. This guide prepares those steps; it does not authorize or perform them.
