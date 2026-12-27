# DoseBuddy production TiDB recovery

Status: Worker `dosebuddy` serves the TiDB Cloud `dosebuddy` database. The December 22, 2026 cutover deployed version `e69dcb9b-d657-47f2-9184-ff1f99e31526` at 100% with `DATABASE_URL` and a rotated `JWT_SECRET`. The previous database service is unavailable. An older Worker version that points to it is not a recovery path.

## Recovery boundary

- The free MySQL-compatible TiDB Cloud Starter plan takes daily automatic snapshots, retains them for one day, restores to a **new** instance, and has no point-in-time restore or manual backup. The user reported that the latest visible snapshot on December 22 was dated **December 21 at 17:00**, before the production cutover. The earlier restore rehearsal also used an empty pre-cutover snapshot. **Recovery of accounts and medicine data created after cutover is not yet verified.** Check the original instance's Backup page for a completed post-cutover snapshot and record its timestamp before relying on it.
- A restored instance has new credentials. Its `dosebuddy` schema, table inventory, foreign keys, CHECK constraints, and row counts must be verified before any Worker switch. Do not restore over or delete the current instance.
- Cloudflare Worker code rollback does not roll back TiDB records. The previous database service is not a verified target, and the old JWT signing secret must not be reused with a database that may reuse numeric user IDs. Expect users to sign in again after a recovery secret rotation.

## If production writes fail

1. Record the failing route, HTTP status, Worker version, and time without recording tokens or patient data. Check the live Worker deployment is a single version at 100%, that the `DATABASE_URL` and `JWT_SECRET` bindings exist by **name**, and that the database is reachable. Do not print secret values.
2. Preserve the current TiDB instance. For a code-only fault, fix and test the Worker against a disposable TiDB database, stage a new Worker version, inspect its bindings, then deploy it at 100%. Keep the existing TiDB database and signing secret when user identities are unchanged.
3. For database corruption or loss, restore the latest completed TiDB snapshot to a **separate** instance in the TiDB Cloud console. Note the snapshot time and the gap between it and the incident. Do not delete the source or the rehearsal instance.
4. Create a new password for the restored instance. Verify its `dosebuddy` schema through the serverless driver: a snapshot before the in-app notification migration has 32 tables and 45 foreign keys; after it, 33 tables and 46 foreign keys. Both have 16 CHECK constraints. Verify foreign-key and CHECK enforcement, then compare record counts and application-specific relationships with the snapshot time; do not publish patient rows.
5. Build a new `DATABASE_URL` secret in memory for the restored instance. The current adapter accepts the verified TiDB Cloud gateway hostname, port `4000`, and database path `/dosebuddy`; if the restored gateway differs, validate a narrowly scoped adapter change against that restored instance before switching production. Rotate `JWT_SECRET` to a new random value for a database restore or identity rewind.
6. Stage code and the new `DATABASE_URL` and, when required, `JWT_SECRET` together with `wrangler versions upload --secrets-file` using a short-lived private JSON file outside Git and OneDrive. Inspect the staged version's binding **names**. `versions upload` does not move production traffic.
7. Deploy exactly one staged version at 100% with `wrangler versions deploy <version-id>@100% --name dosebuddy --yes`. Verify `deployments list`, `/api/health`, sign-in, a controlled authenticated database read and write, and the scheduled trigger. The browser may need a fresh sign-in after JWT rotation.
8. Keep both TiDB instances until data and application behavior have been checked. Do not copy older snapshot rows over newer production rows or point the Worker at an unavailable prior service.

Cloudflare's version upload preserves existing secrets omitted from a secrets file, and a deployment can assign 100% of traffic to one version. A 100% rollout can still take time to propagate across Cloudflare locations, so verify the active deployment after the switch.

References: [TiDB Cloud Starter backup and restore](https://docs.pingcap.com/tidbcloud/backup-and-restore-serverless/), [Cloudflare Worker secrets](https://developers.cloudflare.com/workers/configuration/secrets/), [Cloudflare Worker versions and deployments](https://developers.cloudflare.com/workers/versions-and-deployments/).
