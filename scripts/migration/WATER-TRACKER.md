# Water tracker database setup

The production TiDB `dosebuddy` schema already contains `water_intake_preferences`, `water_intake_entries`, and `water_reminder_dispatches`. Their authoritative fresh-database definitions are in `tidb-fresh-schema.sql`. Do not run the additive `water-tracker.sql` against populated production; it remains for disposable local MySQL integration tests.

The dashboard card shows water logging and daily progress. Its gear opens settings for the optional goal, clinician limit, reminder interval, waking hours, quiet hours, and pause state. Notification Preferences links to the same settings. Reminders default off and stop at the goal, during quiet hours, outside waking hours, while paused, or when a clinician fluid limit is selected. The user's saved IANA time zone determines local day boundaries.

Run `scripts/migration/test-water-local.ps1` from the repository root to verify the local MySQL migration and authenticated add, deduplication, undo, goal, history, and account isolation. It uses a fresh `127.0.0.1` disposable schema and removes it afterward. `scripts/migration/test-tidb-write-smoke.ps1` exercises the same Worker flows against a disposable TiDB database with outbound push mocked.

For future TiDB schema changes, first establish a current recovery point, rehearse against a separate database, and review the exact DDL and post-verification before changing production. See [production recovery](TIDB-PRODUCTION-RECOVERY.md).
