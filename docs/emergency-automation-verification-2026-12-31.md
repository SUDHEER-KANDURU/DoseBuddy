# Emergency automation verification — 31 December 2026

## Scope and method

This is a local, independent review of the emergency and caregiver paths in the current source tree. I traced patient actions through the frontend, authenticated Worker routes, relationship and consent queries, notification attempts, and caregiver reads. I also searched the repository for caregiver selection, approval, and location prompts. The production site and real caregiver devices were **not** exercised. No production data, migration, deployment, commit, or push was performed.

Files inspected directly: `DoseBuddy_frontend/app.js`, `DoseBuddy_frontend/index.html`, `DoseBuddy_frontend/polish.css`, `DoseBuddy_frontend/responsive.css`, `DoseBuddy_frontend/style.css`, `cloudflare-worker/index.ts`, `cloudflare-worker/emergency-workflow.ts`, `cloudflare-worker/emergency-sharing.ts`, `cloudflare-worker/emergency-region.ts`, `cloudflare-worker/caregiver-support.ts`, `DoseBuddy_Backend/src/main/java/com/example/dosebuddy/controller/AuthController.java`, `DoseBuddy_Backend/src/main/java/com/example/dosebuddy/service/CaregiverAccessService.java`, `scripts/migration/tidb-fresh-schema.sql`, `scripts/migration/apply-emergency-assistance.mjs`, `scripts/migration/test-tidb-write-smoke.mjs`, `database-migrations-emergency-assistance.sql`, `tests/emergency-assistance.test.ts`, `tests/emergency-settings-ui.test.ts`, `tests/emergency-sharing.test.ts`, `tests/emergency-workflow.test.ts`, `tests/emergency-region.test.ts`, `tests/caregiver-ui.test.ts`, `tests/patient-dashboard-context.test.ts`, `tests/worker-routes.test.ts`, and `tests/integration/emergency-migration.mysql.test.ts`. I also searched all source directories, including the Spring backend, for recipient and location prompts.

## Verification table

“PASS” below means verified by the named local test or source trace. It does not mean production delivery was observed.

| Feature | Existing behavior found | Required behavior | Result and evidence |
|---|---|---|---|
| Emergency Help | Separate caregiver alert button and location checkbox; region dropdown | One emergency action, approved recipients and available location resolved automatically | **PASS locally** — `emergency-assistance.test.ts` verifies one initiation and no emergency recipient or sharing controls. |
| Emergency caregiver alert | Event dispatcher already iterated approved relationships, but the UI waited for another click | Notify every eligible approved caregiver | **PASS locally** — `emergency-workflow.test.ts` covers zero, one/two eligible recipients, failure isolation, and duplicate prevention. |
| Emergency location | One-off browser lookup did not share until checked; note-only update erased coordinates | Obtain immediately; share only with prior app consent and browser permission | **PASS locally** — location starts with Emergency Help; server gates event sharing on stored consent; tests cover consent off, invalid access, accuracy, note preservation, and stop. Browser permission cannot be bypassed. |
| First notification location | Initial manual alert dispatched before location was available | Announce available location and accuracy at dispatch | **PASS locally** — initial lookup can supply coordinates before dispatch; push/email announce availability, timestamp, and accuracy with a signed-in event link. Coordinates stay out of lock-screen and email text. |
| Nearby hospitals | Lookup ran after browser location; no reliable fallback when permission failed | Automatic nearby search, graceful empty/provider failure | **PASS locally** — mocked route results and permission-denied fallback tested. Live provider coverage was not verified. |
| Hospital directions | Link existed only when coordinates were present | Directions for every listed result | **PASS locally** — listings without a usable destination are excluded; remaining cards get a Google Maps directions URL. URL construction is tested and follows the [Google Maps URL format](https://developers.google.com/maps/documentation/urls/get-started). External navigation was not launched in this review. |
| Caregiver live map | Emergency dialog had a map, account did not | Authorized account map with fresh/stale labels and directions | **PASS locally** — caregiver account now polls active events and updates a map; VM test covers marker update/removal and stale labeling. Real device rendering remains unverified. |
| Revoked caregiver | Read routes checked active relationship; active event coordinates remained after last revoke | Deny subsequent reads and updates immediately | **PASS locally** — server checks active, consented relationship on each read/response; last-caregiver revocation clears event coordinates. Workflow tests cover read and response denial. Already delivered notifications cannot be retracted. |
| Emergency calling | India dropdown with 112/108 | No region picker; verified numbers and safe fallback | **PASS locally** — Worker connection country maps IN/US/CA/GB/AU to verified numbers; unsupported/unknown country shows direct-dial guidance. A VPN or travel can make connection location inaccurate. |
| Missed-dose caregiver alerts | Worker joins active relationships with missed-dose permission | Send to all eligible caregivers without a picker | **PASS by existing unit tests** — `caregiver-alerts.test.ts`, `missed-dose-batch.test.ts`, and Worker route checks remained green. |
| Medication reminders | Patient/device subscriptions, no caregiver picker | Preserve existing automatic schedule | **PASS by regression suite** — reminder and delivery tests remained green; scheduling code was not changed. |
| Symptom records | Private quick logs; no automatic symptom notification | Do not add a redundant recipient prompt | **PASS for recipient flow** — no symptom recipient picker exists. Patient-authored updates remain a separate action. |
| Patient-authored updates | Patient had to choose a caregiver from a dropdown | Send to all approved caregivers with update permission | **PASS locally** — `caregiver-ui.test.ts` sends to both eligible relationships; Worker rechecks permission for each ID. This is an explicit patient message, not an automatic symptom diagnosis. |
| Health sharing | Per-record permissions and caregiver patient IDs | Resolve access from active relationship | **PASS by existing route tests** — symptoms, water, medicine, adherence, and reports remain independently authorized. |
| Doctor reports | Authenticated patient-owned report endpoint | No caregiver picker or cross-patient exposure | **PASS by existing route tests** — report ownership and range tests remained green. |
| Caregiver patient selection | Dashboard selector appears only for multiple linked patients | Auto-select one; allow choice for multiple | **PASS locally** — `patient-dashboard-context.test.ts` verifies active relationship selection and account-switch handling. |
| Caregiver signup | Hidden legacy patient-email field; Spring signup required it | Invitation is the link source | **PASS locally** — hidden field and Spring requirement removed; Spring tests passed. |

## Prompts found and decisions

Removed from Emergency Help: calling-region selection, caregiver-management button, location-sharing checkbox, second “Start emergency alert” button, and emergency medical-profile form. The profile editor now lives in Care & Safety setup. The patient-update recipient dropdown and hidden caregiver-signup patient-email field were also removed. A stale API error asking the patient to choose a caregiver was corrected.

Retained outside the emergency path: patient invitation and permission choices, initial emergency alert/location consent, optional medical-profile sharing, and permission edits/revocation. These determine access to sensitive health and location data. Retained during an active event: call links (never dial automatically), Retry location, optional location description if GPS is unavailable, Stop sharing, Resolve event, and Close. A caregiver chooses a patient only when multiple approved patients are linked. A fallback city search appears only when browser location is unavailable.

## Security, delivery, and data findings

- Worker event creation uses the authenticated patient ID. Caregiver event lists, reads, responses, and notification dispatch recheck an active, consented relationship. Location writes require the owning patient and an active, unexpired sharing event. Tests cover a different patient ID and revoked caregiver.
- Manual Emergency Help can alert approved caregivers without prior automatic-AI consent. Location sharing still requires the saved emergency-location choice. AI-triggered alerts require prior automatic-alert consent. Both paths function without a linked caregiver for calling and hospital search.
- Initial coordinates are recorded before dispatch when the browser returns them quickly. Notifications contain the event time, location availability/accuracy when present, and an authenticated link. Provider acceptance and caregiver acknowledgment are separate from emergency-service contact. Retry ledger behavior was preserved.
- Location is marked **live** only when the latest browser update is under two minutes old; otherwise the caregiver sees **last known**. Updates are foreground browser activity and can stop if the tab/device sleeps. A four-hour expiry and Stop sharing clear the location server-side.
- Added `accuracy_m` to the fresh schema and prepared `scripts/migration/emergency-location-accuracy.sql` for existing databases. The Worker now falls back to existing columns when `accuracy_m` is absent, while `scripts/migration/emergency-location-accuracy.mjs` checks and adds the column once. The migration is still unverified on the target production database and was not run there. Without it, location sharing works but accuracy is unavailable to caregivers.
- Regional call numbers are inferred from Cloudflare's connection country. Sources: [India 112](https://www.mha.gov.in/emergency-response-support-system-erss/), [India ambulance 108](https://www.nhm.gov.in/index1.php?lang=1&level=2&lid=189&sublinkid=1217), [US 911](https://www.911.gov/calling-911/), [Canada 911](https://crtc.gc.ca/eng/phone/911/), [UK 999](https://www.gov.uk/guidance/999-and-112-the-uks-national-emergency-numbers), [Australia 000](https://www.acma.gov.au/emergency-calls), and [Cloudflare country field](https://developers.cloudflare.com/workers/runtime-apis/request/). The UI warns that connection country can be wrong when traveling or using a VPN.

## Tests and limitations

- `npm run build`: passed.
- `npm run test:unit`: **786 passed, 0 failed** in the combined working tree at the time of this review. Later release-readiness tests are recorded separately.
- Spring `mvnw.cmd test -q`: **28 passed, 0 failed** in the combined working tree.
- `npm run test:workerd`: Web Push runtime and 10,000-row scheduler checks passed.
- `npm run i18n:check`: passed in the combined working tree.
- `wrangler deploy --dry-run`: passed; no deployment.
- `npm run test:integration`: 11 tests were skipped automatically because no disposable MySQL URL was configured. No production database was contacted.

Remaining verification: complete the separate release-readiness review and its disposable database migration test, then test a synthetic patient and two synthetic caregivers on the deployed stack with real browser geolocation and notification permissions. Check Google Maps navigation on an actual device. Delivery by external push/email and availability of public hospital data cannot be guaranteed by local tests.

Post-review update (1 January 2027): the disposable MySQL and TiDB migration rehearsals passed. The guarded production `accuracy_m` migration reported `TIDB_ACCURACY_MIGRATION_PASS mode=applied` with one emergency event before and after. See `docs/emergency-release-readiness-2026-12-31.md` for the remaining real-device verification gate.
