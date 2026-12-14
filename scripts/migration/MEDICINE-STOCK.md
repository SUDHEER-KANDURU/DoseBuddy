# Medicine stock migration

The stock schema is a separate additive migration. The checksum-locked canonical migration remains unchanged. The SQL is registered as `medicine-stock` in `registry.mjs`; the migration gate checks its normalized SHA-256 and requires its own approval phrase.

## Local validation

Run `& '.\scripts\migration\test-stock-local.ps1'` in PowerShell from the repository root. The runner accepts a masked localhost MySQL password, verifies host, port and server identity, creates a fresh `dosebuddy_test_stock_...` schema, executes the migration twice, checks stock/refill behavior, and removes only that verified disposable schema. Never pass a shared or production URL to the integration test.

## Controlled application to any shared environment

1. Identify the target database from its configured Worker binding. Confirm the host, port, schema, operator and current deployment. Do not infer safety from a row count.
2. Run `medicine-stock-preflight-readonly.sql`. Require all four prerequisite tables and required columns, no other open transactions or pending metadata locks. Stock table count must be 0 for a first rollout or 3 for a verified rerun. A partial table set requires investigation; do not continue automatically.
3. Verify a fresh restorable backup and a tested restore procedure. Record the backup manifest and migration file checksum. Confirm the current SQL matches the registered normalized SHA-256.
4. Prepare the migration through the existing `medicine-stock` migration profile in the production migration orchestrator. It requires fresh target, backup, preflight and wrapper evidence and a separate final approval using `APPROVE_DOSEBUDDY_MEDICINE_STOCK_MIGRATION`. The approval must be bound to the exact target and expire after ten minutes. Never reuse approval from another migration.
5. Apply the registered `medicine-stock.sql` only through the controlled wrapper and then run `medicine-stock-postverify-readonly.sql`. Confirm three tables, seven foreign keys, seven CHECK constraints, unique per-medicine event and reminder-cycle keys, and the `SET NULL` occurrence delete rule. Review and resolve any mismatch before enabling the feature.

This task does not apply the migration to production or shared data. Until the migration is applied, existing medicine creation without stock remains available; stock-enabled creation returns a clear prerequisite error.
