<div align="center">

<br/>

# DoseBuddy

### Medicine reminders, health tracking, and AI assistance

<br/>

**DoseBuddy** helps people plan medicines, record doses, track water and vitals, and review their health routine in one website. It also offers optional caregiver sharing and AI-assisted guidance. It is a reminder tool, not a substitute for medical advice.

<br/>

</div>

---

## Get started

1. Open the [DoseBuddy website](https://dosebuddy-frontend.dosebuddy-health.workers.dev/).
2. Create an account with email and a verification code, or choose **Continue with Google**. Existing users can sign in with their account.
3. Add a medicine, its dosage, and the times prescribed by your clinician. Review any details extracted from an uploaded prescription before saving them.
4. On the dashboard, mark each dose when taken. You can also set an optional water goal and record water intake.
5. To receive background reminders, allow browser notifications and enable them separately on every device you use. Use Notification Preferences to check delivery status and send a test push.

You can invite a caregiver from **Care & Safety** and choose exactly which information they may see. Caregiver access is optional and can be revoked.

The [screenshots](#screenshots) show these features without using anyone's private health information.

---

## About the Project

DoseBuddy helps people maintain medication routines while keeping each dose traceable. The current application uses a static browser client, a Cloudflare Worker API, TiDB Cloud through `@tidbcloud/serverless`, and a scheduled Worker reconciliation job for dose occurrences.

### What DoseBuddy Provides

| Challenge | DoseBuddy's Solution |
|---|---|
| Forgetting a scheduled dose | User-local schedules, foreground reminders, and eligible Web Push delivery |
| Tracking whether a dose was taken | Authoritative dose occurrences and intake history |
| Time-zone and DST errors | IANA time-zone storage and server-side occurrence resolution |
| Duplicate reminder delivery | Stable event identities, delivery claims, and a retry ledger |
| Prescription data entry | Gemini Vision OCR and structured medicine extraction |
| Health questions and trends | Unified AI assistant, vitals, BMI, adherence, and reports |

> **Reminder delivery:** browser notifications require permission, a valid Push subscription, configured VAPID credentials, and supported device settings. Provider acceptance does not prove that a device displayed or played a notification.

---

## Key Highlights

<div align="center">

|  JWT Auth |  Dose Ledger |  Web Push |  Time Zones |
|:---:|:---:|:---:|:---:|
| Access and refresh tokens | Pending, taken, and missed states | Service Worker notification rendering | IANA zones and DST-aware scheduling |

|  AI Assistant |  Prescription OCR |  Health Analytics |  Themes |
|:---:|:---:|:---:|:---:|
| Health and medicine guidance | Extract medicine details from uploads | Adherence, history, BMI, and vitals | Responsive light and dark modes |

</div>

---

## Features

<details>
<summary><b> Medication & Adherence</b></summary>
<br/>

- **Medication Management** — Create, update, and delete medications with multiple daily times
- **Dose Occurrences** — Stable per-dose identities for pending, taken, and missed transitions
- **Mark as Taken** — Authorized, idempotent intake updates with legacy-schema compatibility
- **Missed-dose Reconciliation** — Scheduled Worker processing with a one-minute grace boundary
- **Adherence Insights** — History, trends, streaks, and dashboard summaries

</details>

<details>
<summary><b> Notifications</b></summary>
<br/>

- **Foreground Alerts** — Browser notifications and optional sound when a page is active and browser policy permits
- **Background Web Push** — Service Worker push handling and notification-click navigation
- **Subscription Lifecycle** — VAPID public-key retrieval, authenticated subscribe/unsubscribe, expiration handling, and diagnostics
- **Duplicate Prevention** — Stable notification event IDs and delivery-attempt claim records
- **Time-zone-aware Scheduling** — User-local time, date boundaries, and daylight-saving transitions handled server-side

</details>

<details>
<summary><b> AI & Health Features</b></summary>
<br/>

- **Unified AI Assistant** — Conversational medicine, symptom, and health guidance
- **Prescription OCR** — Image and document extraction for medication details
- **Vitals & BMI** — Record and review health measurements
- **Caregiver Access** — Authorized patient/caregiver views where configured

</details>

---

## Tech Stack

### Current Runtime

| Technology | Role |
|---|---|
| Cloudflare Workers | TypeScript API and scheduled reconciliation |
| TiDB Cloud Starter | Users, medications, intake ledger, occurrences, subscriptions, and delivery attempts |
| `@tidbcloud/serverless` | Database access from the Worker over HTTPS |
| Cloudflare Workers Static Assets | Frontend hosting |
| Vanilla JavaScript | SPA rendering, authenticated API client, Service Worker registration |
| Service Worker + Push API | Background notification display on supported browsers |
| VAPID | Web Push application-server authentication |

### Supporting Services

| Provider | Purpose |
|---|---|
| Groq | Optional AI-assisted medicine and health guidance |
| Google Gemini | Optional prescription-image extraction |
| Legacy Spring Boot project | Retained under DoseBuddy_Backend; the Cloudflare Worker is the current API runtime |

---

## System Architecture

~~~
┌──────────────────────────────────────────────────────────────────┐
│                           USER BROWSER                            │
│  Static SPA · Service Worker · Push Subscription · Optional Audio │
└──────────────────────────────┬───────────────────────────────────┘
                               │ HTTPS / JSON
                               ▼
┌──────────────────────────────────────────────────────────────────┐
│                     CLOUDFLARE WORKERS                           │
│ Auth · Medication API · Intake API · AI routes · Scheduled Cron  │
└───────────────────────┬───────────────────────────────┬──────────┘
                        │ TiDB serverless                │ Web Push
                        ▼                                ▼
┌───────────────────────────────┐          ┌────────────────────────┐
│          TIDB CLOUD           │          │   Browser Push Service  │
│ users · medications · times   │          │ Service Worker displays │
│ dose_occurrences · logs       │          │ system notification     │
│ subscriptions · delivery log  │          └────────────────────────┘
└───────────────────────────────┘
~~~

### Reminder Lifecycle

1. A medication schedule is stored with the user's IANA time zone.
2. The scheduled Worker reconciles due occurrences and writes authoritative state.
3. After a committed reminder or missed-dose transition, eligible subscriptions are claimed.
4. The Worker records each delivery attempt and sends a VAPID-signed Web Push request.
5. When the browser receives the push, the Service Worker displays a system notification.

The server can verify a state transition and provider response. Browser receipt and operating-system display remain device-dependent.

---

## Screenshots

The app screenshots use synthetic demo content, not real account or health records. The Google button is a visual stand-in because its third-party script is disabled during documentation capture. The hospital listings and notification delivery status in those previews are illustrative. The final image is a real server push test displayed by Chrome; it contains no medicine or account information.

### Sign in
![Sign in](Screenshots/login.png)

### Email verification
![Email verification](Screenshots/email-verification.png)

### Dashboard
![Dashboard](Screenshots/dashboard.png)

### Add Medicine
![Add Medicine](Screenshots/add-medicine.png)

### Analytics & Reports
![Analytics and reports](Screenshots/analytics.png)

### Dose History
![Dose history](Screenshots/history.png)

### BMI Calculator
![BMI calculator](Screenshots/bmi.png)

### Vitals Log
![Vitals log](Screenshots/vitals.png)

### Nearby Hospitals
![Nearby hospitals](Screenshots/hospitals.png)

### AI Assistant
![AI assistant](Screenshots/assistant.png)

### Water Intake
![Water intake](Screenshots/water.png)

### Streaks & Achievements
![Streaks and achievements](Screenshots/streaks.png)

### Notification preferences and delivery status
![Notification preferences](Screenshots/notifications.png)

### Real background push test
This alert was sent by the live DoseBuddy Worker to a subscribed browser and appeared in Chrome's notification area. It verifies that particular test delivery, not future medicine or water delivery on every device.

![Real DoseBuddy server push test in Chrome's notification area](Screenshots/real-push-test.png)

### Caregiver support
![Caregiver permissions and invitation](Screenshots/caregiver.png)

---

## Project Structure

~~~
DoseBuddy/
├── cloudflare-worker/              # Current TypeScript Worker API
│   ├── index.ts                    # Routes, auth, Cron entry point
│   ├── scheduling.ts               # IANA zone and DST occurrence resolution
│   ├── dose-occurrences.ts         # Authoritative dose-state transitions
│   ├── notification-delivery.ts    # Delivery claim and retry ledger
│   └── web-push.ts                 # VAPID Web Push requests
├── DoseBuddy_frontend/             # Static SPA and Service Worker
│   ├── app.js                      # UI, API client, foreground reminders
│   ├── sw.js                       # Background push and notification clicks
│   ├── index.html                  # Application shell
│   └── wrangler.jsonc              # Static asset Worker configuration
├── DoseBuddy_Backend/              # Legacy Spring Boot implementation
├── tests/                          # Unit, Worker-runtime, and MySQL integration tests
├── database-migrations.sql         # Canonical additive MySQL migration
├── wrangler.jsonc                  # API Worker and Cron configuration
└── README.md
~~~

---

## API Overview

### Authentication

| Method | Endpoint | Description |
|---|---|---|
| POST | /api/auth/signup | Create an account |
| POST | /api/auth/login | Sign in and receive tokens |
| POST | /api/auth/refresh | Refresh an access token |

### Medication & Intake

| Method | Endpoint | Description |
|---|---|---|
| POST | /api/medications/add | Add medication and schedule |
| GET | /api/medications/today/{userId} | Get today's medicines |
| POST | /api/logs/mark | Mark an authorized dose taken or missed |
| POST | /api/logs/mark-missed-batch | Reconcile eligible missed doses |
| GET | /api/logs/today/{userId} | Read today's intake state |

### Time Zone & Push

| Method | Endpoint | Description |
|---|---|---|
| GET / PUT | /api/user/time-zone | Read or save the user's IANA time zone |
| GET | /api/push/vapid-key | Get the public VAPID key |
| POST | /api/push/subscribe | Save a browser Push subscription |
| POST | /api/push/unsubscribe | Disable a saved subscription |
| POST | /api/push/test | Send a controlled test push to the authenticated user |

---

## Installation & Setup

### Prerequisites

| Tool | Version |
|---|---|
| Node.js | Current LTS recommended |
| npm | Bundled with Node.js |
| MySQL | 8.0+ |
| Wrangler | Installed through project dependencies |
| Browser | Current Chrome, Edge, Firefox, or another Push-capable browser |

### Step 1 — Install dependencies

~~~
git clone https://github.com/SUDHEER-KANDURU/DoseBuddy.git
cd DoseBuddy
npm install
~~~

### Step 2 — Configure local secrets

Keep secrets outside Git. The API Worker expects these secret names:

| Secret | Required | Purpose |
|---|---:|---|
| JWT_SECRET | Yes | Signs access and refresh tokens |
| DATABASE_URL | Yes | TiDB Cloud Starter connection URL; configure only as a Worker secret |
| VAPID_PUBLIC_KEY | For Web Push | Browser subscription public key |
| VAPID_PRIVATE_KEY | For Web Push | Server-side VAPID signing key |
| VAPID_EMAIL | For Web Push | VAPID contact subject |
| GROQ_API_KEY | Optional | AI assistant |
| GEMINI_API_KEY | Optional | Prescription OCR |

Never place private keys, connection strings, or API keys in frontend files, source control, or screenshots.

### Step 3 — Prepare a local database

Use a dedicated disposable MySQL schema for local integration testing. The production TiDB schema is already installed; [TIDB-FRESH-SETUP.md](scripts/migration/TIDB-FRESH-SETUP.md) documents its 32-table structure and disposable validation. Do not run either schema file against the populated production database.

### Step 4 — Run checks

~~~
npm run test:unit
npm run build
npm run test:workerd
npx wrangler deploy --dry-run
~~~

MySQL integration tests require a loopback-only disposable database URL supplied at runtime:

~~~
npm run test:integration
~~~

On Windows, the guarded local runner prompts for the MySQL password without echoing it, creates a separate disposable schema for each integration check, and removes each schema after its check:

~~~powershell
& '.\scripts\migration\test-all-local.ps1'
~~~

It requires local MySQL 8 on `127.0.0.1:3306` and verifies the server identity before creating or removing a schema. It does not target the production database.

### Step 5 — Run locally

~~~
npx wrangler dev
~~~

The Worker requires an ignored local `DATABASE_URL` pointing to a disposable TiDB test database. Do not point local write-capable commands at production.

---

## Deployment

The repository contains two Cloudflare Worker configurations:

| Component | Configuration | Purpose |
|---|---|---|
| API Worker | [wrangler.jsonc](wrangler.jsonc) | API, Cron reconciliation, required secret names |
| Frontend | [DoseBuddy_frontend/wrangler.jsonc](DoseBuddy_frontend/wrangler.jsonc) | Static application assets and Service Worker |

Before deploying:

1. Run the validation commands above.
2. Confirm the intended Worker name and environment.
3. Confirm `DATABASE_URL` and `JWT_SECRET` are present as Worker secrets and the TiDB target is correct without printing their values.
4. Confirm the TiDB schema and recovery snapshot before any database change.
5. Verify login, medication creation, timezone persistence, and a controlled push test.

Do not treat a successful API response or a Web Push provider acceptance as proof of on-device notification display.

---

## Testing

The test suite covers:

- JWT-protected Worker routes and authorization
- Medication creation, deletion, and intake transitions
- Time-zone validation, UTC boundaries, and DST scheduling
- Dose occurrence concurrency and duplicate prevention
- Push subscription, delivery claims, expiry, retries, and Service Worker payload handling
- Migration convergence and local MySQL rollback recovery
- AI-assistant and frontend regression behavior

Run all non-MySQL checks with:

~~~
npm run verify
~~~

---

## Future Scope

- [ ] Installed-PWA and mobile notification experience validation
- [ ] Native mobile clients for platform-specific sound and delivery guarantees
- [ ] Caregiver escalation workflows
- [ ] Expanded medication-interaction review
- [ ] Multi-language accessibility support

---

## Author

<div align="center">

<br/>

**Sudheer Kanduru**

*Full-Stack Developer · B.Tech CSE (AI & ML) · SRMIST*

<br/>

[GitHub profile](https://github.com/SUDHEER-KANDURU)

<br/>

</div>
