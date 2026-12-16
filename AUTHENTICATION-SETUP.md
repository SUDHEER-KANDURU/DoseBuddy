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

### Optional Gmail SMTP test in an isolated local environment

The Worker now supports `EMAIL_PROVIDER=gmail` explicitly. With no setting, or with `EMAIL_PROVIDER=resend`, the existing Resend path stays active. Gmail uses Cloudflare's native sockets to connect to `smtp.gmail.com:465` with implicit TLS and validated certificates, then AUTH LOGIN. Configure `GMAIL_SMTP_USERNAME` and `EMAIL_FROM_ADDRESS` as public local variables; the sender address must exactly match the Gmail login address. Put `GMAIL_SMTP_APP_PASSWORD` only in your ignored `.dev.vars`, entered privately on your own computer. Keep `EMAIL_PROVIDER_API_KEY` available if testing Resend again. Never copy the isolated probe's secret or actual password into Git, chat, or the frontend.

The Gmail transport currently accepts ASCII email addresses only; it does not claim SMTPUTF8 support. Each SMTP submission has a shared 30-second deadline. If Gmail's final DATA response is lost, DoseBuddy does not retry or switch providers, and the existing OTP remains verifiable until its normal five-minute expiry. A confirmed rejection invalidates that OTP. The existing 60-second resend cooldown still applies.

For a future end-to-end Gmail OTP check, first point local Hyperdrive at a fresh disposable database, apply the reviewed authentication migration **only there**, set `EMAIL_PROVIDER=gmail` and the three Gmail settings in local `.dev.vars`, then start `wrangler dev` locally and use a controlled test account and inbox. Verify registration, resend, recovery, the five-minute expiry, cooldown, and no duplicate mail after a forced DATA-response loss. Do not use production accounts or the production Hyperdrive binding. The isolated SMTP delivery probe proved one message reached an inbox; it did not verify the DoseBuddy OTP integration or long-term reliability.

For browser testing, start the backend locally on port 8787 and the frontend locally on port 8788. The frontend selects the local API automatically when its hostname is `localhost` or `127.0.0.1`. Set `ALLOWED_CORS_ORIGINS` in local `.dev.vars` to include the exact frontend origin. **First point local `HYPERDRIVE` at a disposable development database.** The checked-in binding references production; never run `wrangler dev --remote` or a write-capable local session against it. Cloudflare supports a local-only `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE` connection string for an isolated database; see [Hyperdrive local development](https://developers.cloudflare.com/hyperdrive/configuration/local-development/). Once that isolated connection is verified, use:

```powershell
npx wrangler dev --port 8787
# In another terminal, from DoseBuddy_frontend:
npx wrangler dev --port 8788
```

Never put a real database connection string in `wrangler.jsonc` or a tracked file. The frontend URL is selected in `index.html`; the Worker CORS origin is selected by `ALLOWED_CORS_ORIGINS`. Both are public configuration, not credentials.

## Cloudflare setup for a later approved release

1. In Cloudflare **Workers & Pages > dosebuddy > Settings > Bindings**, verify `HYPERDRIVE` points to the intended production database. The committed `wrangler.jsonc` binds ID `18124332f92a4a538050187dc00e8a84`; verify the actual target, not only the ID.
2. In **Workers & Pages > dosebuddy > Settings > Variables and Secrets**, prepare Worker **secrets** `JWT_SECRET`, `OTP_HMAC_SECRET`, and `EMAIL_PROVIDER_API_KEY`; prepare Worker **variables** `GOOGLE_CLIENT_ID` and `EMAIL_FROM_ADDRESS`. `ALLOWED_CORS_ORIGINS` is a public variable already pinned in `wrangler.jsonc` to the production frontend. If the frontend domain changes, update the exact allowlist in that file. Do not put secret values in `vars` or this repository.
3. Keep deployment configuration and dashboard variables synchronized. A later Wrangler deploy may replace dashboard-only plain variables. Before that deploy, place the approved public `GOOGLE_CLIENT_ID` and `EMAIL_FROM_ADDRESS` values in `wrangler.jsonc` `vars`, or use a reviewed deployment process that preserves dashboard variables. A Google Client ID and sender address are public configuration. Do **not** put the Resend API key, JWT secret, or OTP HMAC key in `wrangler.jsonc`.
4. For an approved release, Cloudflare's CLI commands are `npx wrangler secret put JWT_SECRET`, `npx wrangler secret put OTP_HMAC_SECRET`, and `npx wrangler secret put EMAIL_PROVIDER_API_KEY`, run from the repo root and entered only at the masked CLI prompts. **Do not run them during this preparation task:** Cloudflare says `wrangler secret put` immediately creates and deploys a new Worker version. If secrets must be staged without deployment, use `npx wrangler versions secret put <NAME>` for each and deploy the resulting version only during the authorized rollout. See [Cloudflare secrets](https://developers.cloudflare.com/workers/configuration/secrets/) and [Wrangler commands](https://developers.cloudflare.com/workers/wrangler/commands/workers/).
5. Review `scripts/migration/AUTHENTICATION-UPGRADE.md`; take a fresh backup, test a restore, run the read-only preflight, obtain separate approval for the checksum-registered **authentication** migration, run it on the verified target, and run its read-only post-verification. Do not apply it merely because local tests pass. The already completed streak-history migration is separate.
6. After schema and configuration are verified, deploy backend Worker before frontend. Confirm `/api/auth/config` returns the intended Client ID and no private values. Use controlled test accounts to check Google login, email registration/OTP, password reset, existing-user login and email verification, Google linking with password, logout across devices, and API CORS. Check desktop and mobile. These live checks have **not** been performed by the local test suite.

## Security and release gate

OTP values are random six-digit codes, stored as HMACs using `OTP_HMAC_SECRET`, expire in five minutes, and have five attempts. Requests are limited by hashed email and IP per hour plus a 60-second resend cooldown. Google ID tokens are checked server-side for signature, issuer, audience, expiry, and verified email. Account linking requires the existing password. Password reset, password change, and logout increment `auth_version`, invalidating prior access/refresh tokens on all devices. SQL values are parameterized. Auth routes use generic responses for unknown registration/reset addresses; inspect provider logs privately when troubleshooting delivery.

The existing frontend stores bearer tokens in `localStorage`. An XSS flaw could expose those tokens; HttpOnly cookies would require a separate session/CSRF redesign. The API now returns CORS approval only for exact configured origins; CORS is a browser boundary and does not replace authentication or ownership checks. Missing Resend config returns a safe 503 for email initiation; missing Google ID disables the button. Validate all required configuration before release.

**NO-GO until:** external Google/Resend values are obtained and verified, the authentication migration is separately approved and post-verified on production, public Worker variables and private secrets are in place, and controlled live email/Google/session checks pass. This guide prepares those steps; it does not authorize or perform them.
