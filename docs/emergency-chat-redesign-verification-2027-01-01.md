# Emergency Help and shared chat: local implementation review

**2 January 2027 update:** The production `caregiver_chat_messages` migration was applied after a reported completed backup at 1 January 17:00 UTC. The guarded runner reported `TIDB_CHAT_MIGRATION_PASS mode=applied tables=37 columns=7 indexes=verified foreign_keys=verified`. The earlier pending-migration statements below describe the state of the 1 January review. A live chat send/receive check is still needed.

Date: 1 January 2027. Scope: local verification of the Emergency Help and shared-chat changes. No deployment, production migration, or production data change was made for this work.

## Initial problems and causes

- Emergency Help mixed calling, alert delivery diagnostics, manual location description, a persistent retry button, and caregiver response details in one long patient view. The technical delivery counts came directly from the event response even though provider acceptance does not prove receipt.
- Closing Emergency Help stopped the modal refresh timer. A location watch could continue, but a page reload lost the active event ID and did not resume the watch until the modal opened. The start action could then create a second event with a new request ID.
- Caregiver response buttons did call the server, but they did not check `updated`, had no dedicated action feedback, and allowed repeated clicks. The response upsert also allowed an ACKNOWLEDGED request to downgrade RESPONDING.
- The existing AI conversation tables belong to one user and are unsuitable for a shared patient-caregiver conversation. The one-off patient-approved update is a notification, not a persistent reply channel.

## Implemented locally

- The patient modal now prioritizes emergency call links, a concise event status, a clickable Chat card, location and sharing state, and hospital directions. The normal UI no longer contains delivery counts, a Retry Location button, or Add a Location Description. Consent and stop-sharing controls remain. The caregiver modal keeps the map, last-update/stale label, directions, call link, actions, and a compact medical-profile disclosure.
- The dashboard, sidebar and Emergency Help cards open the same dedicated chat view. One active relationship opens automatically. Multiple relationships get a thread list so a message goes to exactly one care partner. Empty and loading states, timestamps, outgoing and incoming bubbles, send failure/retry state, unread counts, read state, and older-message paging are present.
- A new `caregiver_chat_messages` table is an additive migration. A relationship is the conversation identity. Messages are durable, one-to-one, and deduplicated by relationship, sender, and client request ID. The Worker derives the sender from authentication and checks an active, patient-consented relationship for thread listing, reading, posting, and read receipts. The write itself repeats the authorization predicate so revocation cannot be bypassed by a concurrent request. The migration was **prepared but not run on production**.
- Emergency events are recovered on foreground startup and page visibility return. A single authorized watch is retained across app views, stale callbacks are discarded, and a stalled watch is restarted while visible. Location writes remain throttled by time and movement, and concurrent writes are suppressed. The same event receives subsequent coordinates. The watch stops when sharing is stopped, resolved, expired, or the account signs out. Browser permission denial remains a limitation and does not block calling, chat, or city hospital search.
- The caregiver Acknowledge and I am responding buttons now check the server result, show saving or failure feedback, and disable completed actions. The server keeps RESPONDING monotonic. The patient status derives acknowledgment and response from saved caregiver responses. The existing directions URL and authorization checks remain.
- A pre-existing notification integration fixture ended on 31 December 2026; its medicine dates now move with the test date so the scheduler regression remains valid in future years.

## Local verification

| Check | Result | Scope |
| --- | --- | --- |
| Frontend/TypeScript build | Pass | Syntax, types, regenerated local minified assets |
| Unit suite | 793 passed, 0 failed on isolated release checkout | Includes focused emergency UI and chat rendering/navigation checks |
| Workerd runtime | Pass | Web Push crypto and scheduler volume |
| Spring tests | Pass | Legacy backend regression suite |
| Worker deployment dry run | Pass | Bundling only; no deployment |
| Disposable local MySQL | Auth, caregiver/chat/dose, emergency, report, stock, streak, symptom, water suites passed across the full run and the focused dose rerun | Synthetic accounts and mocked outbound providers; disposable schemas removed |
| `git diff --check` | Pass | No whitespace errors |
| Localization checker | Pass on final rerun | Separate localization changes were present before this task; this check does not verify chat translations |

The MySQL chat test exercised migration repeatability, both sides of a shared conversation, reply/read state, request deduplication, message paging, multiple relationships, unrelated caregiver isolation, and revocation. The emergency MySQL test exercised acknowledged/responding persistence and rejection after revocation. The original full MySQL run's dose suite failed because the synthetic medicine ended on 31 December; two focused dose reruns passed after correcting that fixture, including a final run after the pagination and request-ID additions.

## Browser and mobile limits

The web geolocation watch is designed for a fully active, visible document. The [W3C Geolocation specification](https://www.w3.org/TR/2026/REC-geolocation-20260324/) explicitly says updates are delivered to visible documents and dropped while hidden. Browser permission is required, as described by [MDN](https://developer.mozilla.org/en-US/docs/Web/API/Geolocation/watchPosition). Therefore Android Chrome, an Android installed PWA, iOS Safari, and an iOS installed PWA should all be treated as foreground tracking surfaces here. This implementation resumes when the page becomes visible; it does **not** promise continuous GPS while suspended, closed, or in the background. No real-device trial was performed.

For future native background location, Android requires a visible location foreground service and appropriate location permissions under its [location permission guidance](https://developer.android.com/develop/sensors-and-location/location/permissions). Apple documents background location capability, authorization, and `UIBackgroundModes=location` for native apps in [Core Location](https://developer.apple.com/documentation/corelocation/cllocationmanager/allowsbackgroundlocationupdates). A future native client could send the same event-scoped location updates to the existing authenticated API and must stop on resolve, expiry, or patient stop-sharing. No native implementation was added.

## Not yet verified

- No signed-in patient/caregiver browser pair was available for a live end-to-end chat, emergency, or map trial. Actual device notification receipt and caregiver map freshness were not verified. Test push/email providers were mocked and emergency services were never contacted.
- The in-app browser rejected opening the local `file:` preview under its URL policy. No alternate browser route was attempted; visual inspection in a signed-in browser remains pending.
- No Android Chrome/PWA or iOS Safari/PWA device was available. Background behavior is based on the web specification and code review, not a device measurement.
- Production still needs the additive chat migration before the new chat endpoints can work after a future deployment. The Worker returns a setup error while the table is absent.
- A real signed-in browser pair and mobile devices still need manual acceptance checks before release.

## Files changed for this task

- Frontend: `DoseBuddy_frontend/app.js`, `DoseBuddy_frontend/index.html`, `DoseBuddy_frontend/polish.css`; generated `DoseBuddy_frontend/app.min.js` and `DoseBuddy_frontend/app.min.css`.
- Worker: `cloudflare-worker/index.ts`, `cloudflare-worker/relationship-chat.ts`, `cloudflare-worker/emergency-workflow.ts`.
- Migration and local runners: `scripts/migration/caregiver-chat.sql`, `scripts/migration/tidb-fresh-schema.sql`, `scripts/migration/TIDB-FRESH-SETUP.md`, `scripts/migration/test-tidb-write-smoke.mjs`, `scripts/migration/test-dose-local.mjs`.
- Tests: `tests/caregiver-chat-ui.test.ts`, `tests/emergency-assistance.test.ts`, `tests/emergency-settings-ui.test.ts`, `tests/integration/caregiver-chat.mysql.test.ts`, `tests/integration/emergency-migration.mysql.test.ts`, `tests/integration/migration.mysql.test.ts`.

Other localization files, tests, and temporary outputs in the working tree predated or arrived independently during this task and were preserved. The generated frontend bundles include the current shared working tree, including those unrelated localization edits.
