# DoseBuddy

DoseBuddy is a website for managing medicine schedules and keeping a record of what you have taken. It also brings water tracking, health measurements, reports, and optional caregiver support into one place.

**[Open DoseBuddy](https://dosebuddy-frontend.dosebuddy-health.workers.dev/)**

DoseBuddy helps with reminders and record keeping. It does not provide a diagnosis, replace a clinician, or guarantee that every device will display every notification. Keep another reminder method for time-critical medicines.

## Start using DoseBuddy

1. Create an account with your email and a verification code, or choose **Continue with Google**. You can also reset a forgotten password.
2. Add a medicine with its dosage, instructions, start and end dates, and daily times. If you upload a prescription, check every extracted detail before saving.
3. Open the dashboard to see today's doses. Mark a dose when you take it and review your recorded actions in History.
4. If you want background alerts, allow notifications and enable them on **each** phone or computer you use. Notification Preferences includes a test for that device.
5. Use the other tools only if they help you: water intake, BMI, vitals, reports, AI assistance, and caregiver sharing are optional.

## What the app can do

### Accounts and personal settings

- Sign up with email verification or Google, sign in, and reset a forgotten password.
- Manage your profile, password, email verification, Google sign-in link, and privacy settings from the profile menu.
- Use a patient account for your own routine or a caregiver account for access a patient has approved.
- Switch between light and dark themes. The layout works on desktop and mobile screens.

### Medicines and doses

- Add, edit, and remove medicines with more than one reminder time per day.
- Enter a prescription manually or upload one for AI-assisted extraction. The review screen flags uncertain or missing details; check the original document, including every page, before adding a medicine.
- See today's scheduled doses and whether each is upcoming, due, taken, missed, or otherwise resolved.
- Record dose actions and browse History. History has date, medicine, and status filters and can load older recorded actions. Past recorded actions can remain visible after a medicine is removed.
- Optionally track medicine stock and use refill reminders.

### Reminders and notifications

- Receive eligible medicine, missed-dose, stock, and optional water reminders. The app uses your local time zone for schedules.
- See in-app notifications and mark or dismiss them. Browser push can also show alerts while the page is closed when the browser and device permit it.
- Set notification preferences, choose whether to play sound, and test a browser alert or a server push to the current device.
- Enable push separately on each device. A push service accepting a message does not prove the device displayed it; browser, network, battery, and operating-system settings can affect delivery.

### Health tracking and reports

- Record water intake with quick amounts or a custom amount, choose a daily goal, and optionally set water reminder times.
- Calculate BMI from height and weight, and review saved measurements. BMI is a screening measure, not a diagnosis.
- Log vitals and review recent readings and trends.
- View adherence charts, medicine activity, streaks, and achievements. A perfect streak day requires every scheduled dose to be taken.
- Preview and download a doctor-ready PDF report. Choose its date range and which sections to include, such as medicines, dose history, water, vitals, and BMI.

### Caregiver and safety tools

- A patient can invite a caregiver by email. The caregiver signs in with that address using a caregiver account and accepts the invitation.
- The patient chooses what the caregiver may view, can change those permissions, and can revoke access.
- Patient updates are sent only when the patient chooses to send them and go to every approved caregiver with update permission. Opening Emergency Help alerts all approved caregivers automatically. Live location is shared only if the patient enabled it beforehand and the browser grants location access. DoseBuddy is not an emergency service.

### Assistance and nearby care

- Ask the AI assistant questions about medicines, symptoms, and your schedule. Its answers are informational and should be checked with a qualified clinician.
- Search for nearby hospitals by place or location and open a result in a map. Listings depend on the external places service and may sometimes be unavailable.

## Screenshots and what they show

The app screenshots below use synthetic demo content, not a real person's account or health records. The Google button is a visual stand-in because the documentation capture disables its third-party script. Hospital listings and the delivery status in the settings preview are illustrative. The **background push test** image is different: it is a real test alert displayed in Chrome's notification area.

### Sign in

Use email and password or continue with Google. New users can sign up from this page.

![DoseBuddy sign-in page](Screenshots/login.png)

### Email verification

Enter the code sent to your email address to finish the email verification step.

![Email verification form](Screenshots/email-verification.png)

### Dashboard

See today's medicines, dose counts, recent activity, water intake, and streak progress in one place.

![Patient dashboard with demo data](Screenshots/dashboard.png)

### Add Medicine

Enter medicine details and a schedule manually, or upload a prescription for review before saving.

![Add Medicine form](Screenshots/add-medicine.png)

### Analytics and Reports

Review adherence and health trends, then prepare a PDF report for a clinician.

![Analytics and reports page](Screenshots/analytics.png)

### Dose History

Review recorded dose actions, filter them, and load older entries.

![Dose History page](Screenshots/history.png)

### BMI Calculator

Enter height and weight to calculate BMI and see a general explanation of the result.

![BMI calculator with demo measurements](Screenshots/bmi.png)

### Vitals Log

Save health measurements and review their recent records and charts.

![Vitals Log page](Screenshots/vitals.png)

### Nearby Hospitals

Search a place or use your location to find care locations. The listings shown here are examples, not live search results.

![Nearby Hospitals preview with illustrative listings](Screenshots/hospitals.png)

### AI Assistant

Ask a health or medicine question and review the response with the app's medical disclaimer in mind.

![AI Assistant preview](Screenshots/assistant.png)

### Water Intake

Log water, view progress toward an optional goal, and open settings for reminders.

![Water Intake card](Screenshots/water.png)

### Streaks and Achievements

See consecutive perfect medicine days, weekly progress, and earned milestones.

![Streaks and achievements cards](Screenshots/streaks.png)

### Notification Preferences

Control reminder types and sounds, check this device's subscription, and send a test push.

![Notification preferences preview](Screenshots/notifications.png)

### Real background push test

This alert was sent by the live DoseBuddy Worker to a subscribed browser and appeared in Chrome's notification area. It confirms this one test delivery, not future medicine or water delivery on every device.

![Real DoseBuddy server push test in Chrome's notification area](Screenshots/real-push-test.png)

### Caregiver support

A patient can invite a caregiver and select permissions. This preview did not send an invitation.

![Caregiver invitation and permissions preview](Screenshots/caregiver.png)

### Other features without a screenshot

The gallery does not show every dialog and state. DoseBuddy also has password reset, profile and privacy settings, medicine editing, stock and refill controls, History filters, report preview and PDF download, caregiver invitation acceptance and revocation, emergency settings, notification read and dismiss actions, and light mode.

## For developers

### How it works

The frontend is a JavaScript app served as Cloudflare Worker static assets. A TypeScript Cloudflare Worker handles authentication, medicines, health records, and scheduled reminder processing. It connects to TiDB Cloud with `@tidbcloud/serverless`. A browser Service Worker receives Web Push and displays system notifications when the device allows it. `DoseBuddy_Backend/` contains an older Spring Boot implementation; the Cloudflare Worker is the current API.

| Area | Main files |
|---|---|
| Frontend and Service Worker | `DoseBuddy_frontend/index.html`, `app.js`, `sw.js` |
| Worker API and scheduled jobs | `cloudflare-worker/` |
| Worker configuration | `wrangler.jsonc`, `DoseBuddy_frontend/wrangler.jsonc` |
| Schema and guarded migrations | `scripts/migration/` |
| Tests | `tests/` |
| Documentation screenshots | `Screenshots/`, `scripts/docs/capture-readme-screenshots.mjs` |

### Run checks locally

Use a current Node.js LTS release. Clone the repository, install dependencies, and run the non-production checks:

```sh
git clone https://github.com/SUDHEER-KANDURU/DoseBuddy.git
cd DoseBuddy
npm install
npm run verify
```

`npm run verify` runs unit tests, the TypeScript build, Worker runtime checks, and a Wrangler dry run. Local MySQL integration checks need a separate disposable database. On Windows, `scripts/migration/test-all-local.ps1` prompts for a **local** MySQL password and removes its test schemas afterward.

### Secrets and deployment

The API Worker requires `DATABASE_URL` and `JWT_SECRET` as secrets. Web Push needs `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, and `VAPID_EMAIL`. AI and email features require their corresponding provider configuration. Never place credentials in source files, frontend assets, screenshots, or Git.

The TiDB schema must be prepared before connecting a Worker to a fresh database. The files under [scripts/migration](scripts/migration) contain the schema, migrations, and guarded checks; do not run fresh-schema or disposable-test commands against a populated production database. Check the target Worker, database, secrets, and recovery options before deploying. A successful push-provider response alone is not proof of device display.

## Author

Sudheer Kanduru · [GitHub profile](https://github.com/SUDHEER-KANDURU)
