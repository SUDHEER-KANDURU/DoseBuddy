# Water tracker database setup

The dashboard feature needs the three tables in `water-tracker.sql`. The Worker does not create tables on request. Until this additive migration is applied, authenticated water routes return 503 with a setup message and the card shows an error; it does not save an entry locally as a substitute.

The dashboard card keeps water logging and progress visible. Its gear button opens a popup for the daily goal, clinician limit, reminder interval, waking hours, quiet hours and pause setting. Notification Preferences links to the same popup.

## Local verification

Run `scripts/migration/test-water-local.ps1` from the repository root. It asks for the **local** MySQL root password through a masked prompt. The runner verifies `127.0.0.1:3306`, the local server identity, MySQL 8 and a new empty `dosebuddy_test_water_...` schema before executing fixtures. It applies the migration twice, checks authenticated add/deduplication/undo/goal/history and another account's isolation, then removes only the generated schema. It never connects to Hyperdrive or Aiven.

## Later production rollout

This repository change does not authorize a production migration or deployment. Before a later rollout, create and verify a fresh production backup, rehearse this exact SQL against a restored disposable copy, review the production schema and table constraints, and apply the SQL through a separately approved guarded migration. Deploy the API and frontend only after the tables exist. The three tables are additive; they have foreign keys to `users` and, for the reminder ledger, `push_subscriptions`.

Reminder preferences default off. A reminder is claimed once for each user, push subscription, local day and time slot. If a push result is uncertain, that slot is not retried automatically. Water reminders stop at the chosen goal, during quiet hours, outside waking hours, while paused and when a clinician fluid limit is selected. The user's saved IANA time zone determines local day boundaries.
