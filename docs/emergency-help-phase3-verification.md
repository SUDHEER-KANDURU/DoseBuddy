# Emergency Help Phase 3 — local browser verification

**2 January 2027 update:** The previously pending production chat migration was applied with a guarded runner and reported `TIDB_CHAT_MIGRATION_PASS`. The earlier 503 screenshot showed the missing table before this change. The live chat conversation still needs a send/receive check.

## Scope and environment

Tested the rebuilt frontend in the in-app Chromium browser against `tests/emergency-browser-fixture.mjs` on localhost. The fixture supplies synthetic patient and caregiver sessions and in-memory API responses; it does not contact production, run the real Worker, send push or email, or persist to MySQL/TiDB. Browser checks therefore verify rendered frontend interactions, not real delivery or deployed behavior. The fixture was stopped after testing.

The browser fixture run preceded the later dashboard and active-event chat corrections. Those corrections were merged onto the latest `origin/main` in an isolated release worktree; the unrelated localization edits in the original worktree were preserved.

## Browser results

| Flow | Observed result | Evidence limit |
| --- | --- | --- |
| Patient navigation | Emergency Help opened from the menu. No standalone chat navigation item appeared. The chat card opened the shared conversation within the dialog. Calling links used `tel:112` and `tel:108` from the synthetic region. | No real phone call placed. |
| Patient alert to caregiver | A fresh patient click made one `POST /api/emergency/events`; one active synthetic event was created. The caregiver dashboard then displayed a prominent popup with View emergency and Dismiss. | The visible popup came from the authenticated event-list poll in the synthetic server. Actual push delivery was not observed. |
| Caregiver emergency | View emergency opened the active patient event, map/directions, nearby listing and Patient Chat. The chat card was already visible without a second Patient Chat button. The caregiver profile Emergency Help shortcut was absent. | The map coordinates and hospital are synthetic. |
| Chat | Sent patient and caregiver messages in separate browser tabs. Both sides saw the same two messages, timestamps and read indicators; messages remained after browser reload. The fixture logged one POST for each send and retained one copy of each message. | Fixture memory is not a real database. Revocation and unauthorized accounts were covered by Worker tests, not a real browser/database attempt in this run. |
| AI routing | Typed “I cannot breathe” in the app: emergency assessment ran before ordinary AI, Emergency Help opened, and a concise call-services message appeared. “What are the symptoms of a heart attack?” reached the ordinary synthetic AI response without opening Help. | The fixture imports the actual risk rules but supplies the endpoint response. Other phrasing and provider outages were not browser-tested. Detection remains heuristic. |
| Hospitals and location | Granted synthetic geolocation populated the active location, synthetic nearby hospital and a directions link. The caregiver saw the event location and map. | Google Places, OpenStreetMap latency/fallback, real GPS permission, device background behavior and actual hospital accuracy were not tested. |
| Theme | Screenshots showed the caregiver alert and embedded chat in dark mode and the chat in light mode. The Send button was initially white in dark mode; after the fix it rendered teal (`rgb(0, 196, 190)`), and light mode rendered teal (`rgb(0, 161, 155)`). | The in-app browser viewport bottomed out around 514 CSS pixels. Exact 320/360/390/430 layouts and a mobile keyboard were not verified. |

The patient browser console also reported medicine, streak and hydration failures because the focused fixture did not implement those unrelated endpoint contracts. These cannot establish corresponding defects in the real backend.

## Defects fixed

1. **Alert waited on GPS.** `startEmergencyAlert` waited for geolocation or a three-second timeout before posting. It now starts location acquisition without blocking the caregiver event request. An already available position is included; a later position is sent through the existing event location endpoint. A regression test holds GPS unresolved and confirms the alert request still proceeds.
2. **No prominent caregiver dashboard alert.** A caregiver dashboard popup now reads active events through the authenticated, relationship-scoped API. A delivered emergency push also signals open same-origin app windows to refresh immediately. Foreground polling checks every five seconds if push is unavailable. Dismissal applies to that event for the current browser session. A test checks active-event display and dismissal; a service-worker test checks same-origin messaging and notification display. Provider acceptance and browser permission still determine actual push arrival.
3. **Extra caregiver chat action.** The caregiver Emergency Help dialog shows Patient Chat for an active patient emergency, including one opened from the dashboard alert. A resolved event hides chat. The redundant Patient Chat button and the caregiver profile Emergency Help shortcut were removed. The sidebar Emergency Help entry remains accessible for patients.
4. **White Send button in dark mode.** The emergency CSS used `--primary`, which resolves to near-white in the dark theme. The Send button now uses the existing dark `--accent` token and its hover token. Browser screenshots confirmed the correction in both themes.
5. **Account transition.** The caregiver alert popup is hidden when the authentication view appears, avoiding an old account alert lingering on screen.
6. **Blank live dashboard.** The production browser console showed `getLanguageInfo is not defined` during dashboard startup. The dashboard called this helper without importing it; the release source imports it and the rebuilt bundle has no unbound `getLanguageInfo` reference. Independent dashboard panels now continue loading if the medicine request fails, and empty charts no longer leave a large blank card.

The local browser fixture was adjusted to include the linked synthetic patient and a synthetic caregiver delivery row, and to cap its request log. This affects test fidelity only.

## Automated checks

| Check | Result |
| --- | --- |
| `npm run test:unit` | 813 passed, 0 failed, 0 skipped (two suites) in the isolated release worktree. |
| `npm run build` | Passed; generated frontend assets rebuilt from the edited source. |
| `npm run i18n:check` | Passed. Existing non-English fallback coverage is separate unfinished localization work. |
| `npm run test:workerd` | Web Push runtime and scheduler volume checks passed. |
| `git diff --check` | No whitespace errors; Git printed line-ending conversion warnings. |
| `npx wrangler deploy --dry-run` | Passed in the isolated release worktree. |

Existing `tests/integration/caregiver-chat.mysql.test.ts` and `scripts/migration/caregiver-chat.sql` are present. The earlier documented disposable local MySQL run passed, but it was not rerun after these Phase 3 changes because this session did not have the local database password. The prepared chat migration was previously documented as **not applied to production**; current production schema state was not checked. A deployment must apply and verify that migration before chat can work there.

## Remaining verification

Real linked test accounts against the Worker/database, live Web Push and email receipt, provider-backed hospital results, actual geolocation permission/denial and device background behavior, network interruption, revoked relationships in a browser, and exact 320/360/390/430 mobile widths still need an authorized integration environment. The local browser test cannot establish those results. A normal browser does not guarantee continuous background location or instant notification when push permission, connectivity or device delivery is unavailable.

Verification did not run a production migration or deployment, or change production data or secrets. The production browser showed a 503 response from the chat threads endpoint, consistent with the documented pending chat migration; its exact database cause was not verified in this browser run.
