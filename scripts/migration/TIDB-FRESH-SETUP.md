# DoseBuddy TiDB schema

The production `dosebuddy` database was created on TiDB Cloud before the December 22, 2026 Worker cutover. The active API is `cloudflare-worker/index.ts`; it uses `@tidbcloud/serverless` through `cloudflare-worker/tidb-db.ts` and a private `DATABASE_URL` Worker secret. The frontend does not connect to TiDB directly. The Spring Boot project remains in the repository as legacy code.

`tidb-fresh-schema.sql` is the reviewed **fresh, empty database** definition. It creates 33 tables, 46 foreign keys, and 16 CHECK constraints. It contains DDL only and no user or patient rows. **Do not run it against populated production.** A new disaster-recovery instance must be created from a TiDB snapshot rather than by replaying this empty schema when account data needs recovery. The populated production database needs the separate additive `in-app-notification-reliability.sql` migration before deploying Worker code that reads `missed_notifications.dismissed_at`.

| Area | Tables |
| --- | --- |
| Accounts | `users`, `auth_external_identities`, `auth_otp_challenges`, `auth_otp_rate_limits` |
| Medicines and notifications | `medications`, `medication_times`, `intake_logs`, `dose_occurrences`, `push_subscriptions`, `push_delivery_attempts`, `medicine_tracking`, `medicine_stock_transactions`, `medicine_refill_reminders`, `missed_notifications`, `in_app_notifications` |
| Caregiver and emergency sharing | `caregiver_invitations`, `caregiver_relationships`, `caregiver_alert_attempts`, `emergency_sharing_settings`, `emergency_events`, `emergency_delivery_attempts` |
| Health history | `activities`, `symptom_entries`, `bmi_records`, `vital_records`, `user_streaks`, `streak_dose_history`, `streak_legacy_evidence` |
| AI conversations | `ai_conversations`, `ai_messages` |
| Water tracker | `water_intake_preferences`, `water_intake_entries`, `water_reminder_dispatches` |

## Connection and verification

`DATABASE_URL` has the form `mysql://<username>:<URL-encoded-password>@<TiDB-gateway>:4000/dosebuddy`. Configure it only as a Worker secret or in an ignored local file. The Worker driver sends queries over HTTPS with certificate verification. Never commit the URL, a password, or a TLS private key. `JWT_SECRET` is a separate required Worker secret.

`scripts/migration/test-tidb-serverless.ps1` prompts privately for the current database password and checks the database name, table inventory, and account count without printing user data. `scripts/migration/test-tidb-write-smoke.ps1` creates a random disposable database, rehearses the additive notification migration, exercises real transactions and Worker flows with mocked outbound providers, and removes only that disposable database. Require `TIDB_IN_APP_NOTIFICATION_MIGRATION_PASS`, `TIDB_WRITE_SMOKE_PASS`, and `TIDB_DISPOSABLE_WRITE_SCHEMA_REMOVED`; inspect a STOP line before any retry.

The local MySQL integration runner `scripts/migration/test-all-local.ps1` uses only newly created loopback schemas. Its modular SQL migration files remain for those local tests; they are **not** the procedure for altering the populated TiDB production database.

For production recovery, use [TIDB-PRODUCTION-RECOVERY.md](TIDB-PRODUCTION-RECOVERY.md). TiDB Cloud Starter's free automatic snapshots have a one-day retention window, so confirm a completed post-cutover snapshot before relying on recovery of current accounts.
