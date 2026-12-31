# Emergency Assistance rollout gate

This feature is local code until the emergency schema migration and Worker release are deliberately scheduled. Do not deploy the Worker against the older emergency tables: event, email, response, profile, and retry queries require the new columns and tables.

## Before release

1. Confirm the target is the intended TiDB `dosebuddy` database and a current recoverable snapshot exists.
2. Run `test-emergency-local.ps1` against its disposable local MySQL schema.
3. Run `test-tidb-write-smoke.ps1` against its random disposable TiDB schema. Confirm `TIDB_EMERGENCY_ASSISTANCE_MIGRATION_PASS`, `TIDB_WRITE_SMOKE_PASS`, and `TIDB_DISPOSABLE_WRITE_SCHEMA_REMOVED`.
4. Review `database-migrations-emergency-assistance.sql`. From the repository root, run `& '.\scripts\migration\apply-emergency-assistance.ps1'` and enter the TiDB password only at its masked prompt. Confirm `TIDB_EMERGENCY_MIGRATION_PASS` before releasing the new Worker. The guarded script verifies the exact SQL, target, TLS, original row counts, new tables, columns, and foreign key. The migration adds three tables and event columns, changes the event relationship foreign key to `SET NULL`, and marks existing single-caregiver events expired. It does not delete patient events.
5. Verify the new tables, nine event columns, foreign key rule, and preexisting event count. Then release the Worker and frontend together. Keep calling controls accessible if any provider fails.

## Controlled verification

Use synthetic, consenting patient and caregiver accounts. Check a manual event with zero, one, and two approved caregivers; independent push and email attempt records; duplicate activation; caregiver acknowledgment; revocation; location permission denial; Stop Sharing; event expiration; and a foreground location update. Real provider acceptance does not prove a device displayed an alert. Do not send test emergency alerts to real caregivers.

If release verification fails, stop new traffic to the feature and restore the previously deployed Worker/frontend version. Keep the additive schema and patient event records. Do not attempt to drop the new tables while records or a newer Worker may rely on them. Investigate failed attempts without exposing message contents, addresses, coordinates, or credentials.

Browser location updates run only while the page is active. A closed or suspended tab cannot provide continuous background tracking; a future native client would be needed for that capability. The current event location expires after four hours or sooner when the patient stops sharing or resolves the event. Calling emergency services remains the immediate action; DoseBuddy cannot dispatch an ambulance.
