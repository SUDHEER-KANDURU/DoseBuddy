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

The authenticated `POST /api/locations/suggestions` and `POST /api/locations/hospitals` routes use Places Autocomplete (New), Place Details (New), and Text Search (New) when the server-side `GOOGLE_PLACES_API_KEY` is configured with billing and those APIs enabled. The key stays in the Worker secret; no browser key or Maps JavaScript API is needed. Without it, suggestions use public Photon and hospital discovery uses public Overpass instances. Public services have no availability guarantee, so a 502 can still occur. The map uses locally bundled Leaflet with OpenStreetMap tiles; result cards show the first five of the returned listings and reveal five more per click. Browser location is requested only after “Use my location”; coordinates are sent in a POST body and are not stored by DoseBuddy or inserted into fallback public Maps URLs. Typed place text is sent to the provider for suggestions and search.

Caregiver push alerts reuse the existing Worker VAPID configuration and the caregiver's saved browser subscription. Provider acceptance is recorded separately from browser receipt and operating-system display. A caregiver must enable browser notifications and keep an active subscription. Missed-dose alerts use generic lock-screen text; patient-approved updates include only the short text the patient explicitly enters and sends.

## Access and consent

Patients create invitations and select schedule, adherence, missed-dose, and patient-approved update permissions. Invitations remain pending for seven days and may be canceled by the patient. Caregivers must sign in with the invited email and accept. Patients can edit permissions or revoke the link; server reads and alert dispatch re-check active grants. Existing email-only caregiver links are ignored for authorization.

No AI transcript is forwarded. A patient-approved chat update is sent only after the patient enters short text and explicitly presses the send button. Separately, a conservative server-side possible-emergency signal can show the assistance panel. Automatic alerts require the patient to opt in under **Profile Settings → Emergency Assistance** and choose an active caregiver; the separate `emergency-sharing` migration is required. The Worker checks that consent and relationship before sending a generic alert, and includes coordinates only with separate location-sharing consent. The panel also offers a manual “Notify My Caregiver” action with its own confirmation. Provider acceptance does not prove browser receipt or OS display. The panel shows India’s 112 call action only after the user selects India. DoseBuddy does not diagnose or operate emergency services. See [Automatic emergency caregiver alerts](EMERGENCY_SHARING.md) for the consent and retry rules.

## Local verification

Run `npm run test:unit` and `npm run build`. Tests use mocked Worker database/provider operations and do not prove that a live provider or browser received a push. The separate local MySQL integration suite is destructive to its configured test schema and must only be run through its loopback and disposable-schema safety preflight. Do not point it at production or a shared database.
