# Emergency automation release-readiness review — 31 December 2026

## Decision

**Real-device verification remains open.** The initial independent review made no production database connection, migration, deployment, commit, or push. On 1 January 2027, the user explicitly authorized the live accuracy migration and Git push. The guarded live migration reported `TIDB_ACCURACY_MIGRATION_PASS mode=applied` against `dosebuddy` with verified TLS and the emergency-event count unchanged at 1. Disposable MySQL tests and local mocks still cannot establish real-device geolocation, notification display, or hospital navigation.

## Changes and findings

| Area | Finding and action | Evidence |
|---|---|---|
| Migration | The original accuracy SQL was additive but direct re-execution would fail. Added a guarded runner that checks the table, adds the column once, verifies its type, and refuses an incompatible definition. Inserted an existing synthetic event before migration and checked that it survived two runs. | `scripts/migration/emergency-location-accuracy.mjs`, `tests/integration/emergency-migration.mysql.test.ts`, `tests/emergency-accuracy-migration.test.ts` |
| Existing database compatibility | Worker reads, writes, stop, resolve, expiry, settings disable, and last-caregiver revocation now fall back when only `accuracy_m` is missing. Other database errors remain errors. Coordinates continue to work, but the accuracy label is absent until migration. | `cloudflare-worker/emergency-workflow.ts`, `cloudflare-worker/index.ts`, `tests/emergency-workflow.test.ts` |
| Initial location | Emergency calling is shown without waiting. The patient starts location acquisition at once and waits at most three seconds before alert dispatch. If coordinates arrive later, the same event is updated; the caregiver's authorized event link reads the latest position, and an open caregiver account polls every ten seconds. Initial notification text points to the latest location. No second emergency alert is generated for a location update. | `DoseBuddy_frontend/app.js`, `cloudflare-worker/emergency-sharing.ts`, `tests/emergency-assistance.test.ts`, `tests/emergency-workflow.test.ts` |
| Caregiver map | The account shows active patient emergency events only. One event is selected automatically; multiple active events remain selectable. The map, timestamp, accuracy when recorded, staleness label, and directions use authenticated event reads. Revocation and stop/expiry hide coordinates on subsequent reads. The account clears a previously shown marker and directions if a later authorized read fails. Tracking is **only during a patient-enabled active emergency while the patient browser can supply updates**; no background or indefinite sharing was added. | `DoseBuddy_frontend/app.js`, `cloudflare-worker/emergency-workflow.ts`, `tests/emergency-assistance.test.ts`, `tests/emergency-workflow.test.ts` |
| Hospitals | Search uses browser coordinates, returns provider results without invented facilities, filters results lacking a usable destination, and gives each remaining listing a Google Maps directions URL. Empty/provider failures direct users to emergency calling. Fallback city search appears only when location is unavailable. | `DoseBuddy_frontend/app.js`, `tests/emergency-assistance.test.ts` |
| Notification states | Event creation, push/email provider acceptance, uncertain outcomes, caregiver acknowledgment, and emergency-service contact are separate. The application never treats provider acceptance or caregiver response as proof of emergency-service contact. Claims prevent duplicate initial alerts; uncertain provider outcomes are not replayed automatically. | `cloudflare-worker/emergency-workflow.ts`, `tests/emergency-workflow.test.ts` |
| Report regression | A disposable doctor-report fixture lacked the `clinician_limit` column present in the fresh and water schemas. Updated the fixture; the second disposable run passed. | `tests/integration/doctor-report.mysql.test.ts` |
| Mobile entry | Emergency Help now appears once in the sidebar above Logout; the fixed bottom bar was removed. | `DoseBuddy_frontend/index.html`, `DoseBuddy_frontend/polish.css`, `tests/emergency-assistance.test.ts` |

## Verification

- `npm run build` passed. `npm run test:unit` passed with **790 tests, 0 failures**. Spring tests passed with **28 tests, 0 failures**. Workerd Web Push and 10,000-row scheduler checks passed. `npm run i18n:check` and the Worker dry run passed. The focused late-location and migration helper tests passed.
- Disposable MySQL runs were started by the user through the masked local prompt. The first run exposed the migration metadata check and report fixture failure. After fixes, the report and seven other local integration areas passed. A focused emergency rerun then **passed**, including the repeat migration and retained synthetic event check. The previously omitted caregiver migration test passed in a focused dose runner rerun. Across these guarded runs, **all 11 database integration tests passed**. The runners reported removing each disposable schema afterward.
- The guarded TiDB disposable rehearsal passed, including the accuracy migration twice, preservation of a synthetic emergency event, and removal of the temporary schema. The guarded live migration then passed with one emergency event before and after. External push/email providers, a real caregiver device, browser location permission, public hospital coverage, and mobile navigation were not exercised against production.

## Remaining release gates

1. Test a synthetic patient and approved caregiver on real devices for geolocation permission, map freshness, notification display, and navigation before declaring production readiness.

The original feature and prompt audit is in `docs/emergency-automation-verification-2026-12-31.md`.
