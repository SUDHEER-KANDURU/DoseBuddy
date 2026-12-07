# Caregiver and Family Support

## Database prerequisite

The feature uses the separately registered additive migration `database-migrations-caregiver.sql` (profile `caregiver-support` in `scripts/migration/registry.mjs`). It requires the existing `users`, `dose_occurrences`, and `push_subscriptions` tables and MySQL 8.0 or later. Its profile has a dedicated read-only preflight, post-verification query, normalized SHA-256, and approval phrase. The canonical `database-migrations.sql` remains independent and is not changed by this feature.

### Controlled rollout

Do not invoke this SQL file or a generated wrapper directly against a shared database. The supported code path is `runControlledMigration({ migrationId: "caregiver-support", ... })` in `scripts/migration/orchestrator.mjs`. The caller must provide fresh target identity, consistent backup plus isolated restore and matching fingerprints, profile-specific schema/duplicate/orphan/transaction/metadata-lock checks, exact wrapper verification, and an immediate drift/lock recheck. The workflow then requires the current operator to enter `APPROVE_DOSEBUDDY_CAREGIVER_SUPPORT_MIGRATION` for the displayed context; approval expires after ten minutes and is bound to the profile hash and evidence. Run `scripts/migration/caregiver-preflight-readonly.sql` before approval and `scripts/migration/caregiver-postverify-readonly.sql` only after successful execution. Stop if any caregiver table exists partially or if any prerequisite or result differs from the documented state. The context hash is an integrity binding, not an authenticated signature. This implementation does not authorize or perform production migration execution.

The migration creates:

- `caregiver_invitations` for patient-originated, expiring invitations and recorded consent.
- `caregiver_relationships` for accepted links and four independent permissions.
- `caregiver_alert_attempts` for deduplication, bounded retries, and uncertain provider outcomes. It stores no chat message text.

Until the migration is applied, caregiver endpoints return a migration-required response and caregiver authorization fails closed. Existing `users.patient_email` values do not grant access.

## Provider configuration

Hospital search uses Google Places API (Places API v1) when `GOOGLE_PLACES_API_KEY` is configured. Otherwise, it falls back to public OpenStreetMap Overpass instances, including a regional Asia endpoint as a retry. This avoids requiring a secret for the basic finder, but public search services have no DoseBuddy availability guarantee and regional fallback coverage is limited. The result cards include directions and an embedded map centered on the selected hospital; OpenStreetMap attribution appears with the map. Browser location is requested only after the patient or caregiver activates “Use my location”; coordinates are sent to the Worker in a POST body, not stored by DoseBuddy, and used only for that search. City/neighborhood searches send the entered search text to the Worker and map provider.

Caregiver push alerts reuse the existing Worker VAPID configuration and the caregiver's saved browser subscription. Provider acceptance is recorded separately from browser receipt and operating-system display. A caregiver must enable browser notifications and keep an active subscription. Missed-dose alerts use generic lock-screen text; patient-approved updates include only the short text the patient explicitly enters and sends.

## Access and consent

Patients create invitations and select schedule, adherence, missed-dose, and patient-approved update permissions. Invitations remain pending for seven days and may be canceled by the patient. Caregivers must sign in with the invited email and accept. Patients can edit permissions or revoke the link; server reads and alert dispatch re-check active grants. Existing email-only caregiver links are ignored for authorization.

No AI transcript is forwarded. A chat-related push is sent only after the patient enters a short update and explicitly presses the send button. It is labeled as patient-reported information. DoseBuddy does not classify emergencies; the UI directs users facing immediate danger to local emergency services.

## Local verification

Run `npm run test:unit` and `npm run build`. Tests use mocked Worker database/provider operations and do not prove that a live provider or browser received a push. The separate local MySQL integration suite is destructive to its configured test schema and must only be run through its loopback and disposable-schema safety preflight. Do not point it at production or a shared database.
