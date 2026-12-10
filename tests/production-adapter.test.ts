import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createProductionAdapter, assertMode, assertNoProductionWrite, redact } from "../scripts/migration/production-adapter.mjs";
import { getMigrationDefinition } from "../scripts/migration/registry.mjs";
import { readinessContextHash } from "../scripts/migration/readiness.mjs";
import { createHash } from "node:crypto";

const adapterArgs = (run: any) => ({
  run, mysqlsh: "mysqlsh", wrangler: "wrangler",
  targetUri: "avnadmin@example.test:23079/defaultdb", migrationPath: "x", wrapperPath: "x",
  driftPath: "C:/x/10-gate-drift-readonly.sql", postverifyPath: "C:/x/10-postverify-v0-v9.sql"
});

test("adapter fails closed for unsupported modes and execute without approval", () => {
  assert.throws(() => assertMode("oops"));
  assert.throws(() => assertNoProductionWrite("execute", {}));
  assert.throws(() => assertNoProductionWrite("inspect", { allowExecute: true }));
  assert.equal(redact("mysql://u:p@host password=abc"), "[REDACTED] [REDACTED]");
});

test("dry-run cannot invoke a subprocess", async () => {
  let calls = 0;
  const adapter = createProductionAdapter(adapterArgs(async () => { calls++; return { code: 0 }; }));
  const result = await adapter.runMode("dry-run");
  assert.equal(result.productionWrites, false);
  assert.equal(calls, 0);
});

test("emergency-sharing profile uses its own read-only gates", async () => {
  const migration = getMigrationDefinition("emergency-sharing");
  let calls = 0;
  const adapter = createProductionAdapter({ ...adapterArgs(async () => { calls++; return { code: 0 }; }),
    migrationId: migration.id, migrationPath: migration.path,
    driftPath: String(migration.preflightPath), postverifyPath: String(migration.postverifyPath) });
  assert.equal((await adapter.runMode("dry-run")).productionWrites, false);
  assert.equal(calls, 0);
  assert.throws(() => createProductionAdapter({ ...adapterArgs(async () => ({ code: 0 })), migrationId: migration.id,
    driftPath: "C:/x/caregiver-preflight-readonly.sql", postverifyPath: String(migration.postverifyPath) }));
});

test("inspection uses explicit URI and subprocess failure remains non-writing", async () => {
  const calls: string[][] = [];
  const adapter = createProductionAdapter(adapterArgs(async (_command: string, args: string[]) => {
    calls.push(args);
    return { code: 1, stderr: "password=secret" };
  }));
  await assert.rejects(() => adapter.runMode("inspect"), /\[REDACTED\]/);
  assert.deepEqual(calls[0], ["deployments", "status", "--name", "dosebuddy"]);
});

test("adapter rejects missing URI and unreviewed scripts", () => {
  assert.throws(() => createProductionAdapter({ ...adapterArgs(async () => ({ code: 0 })), targetUri: "" }));
  assert.throws(() => createProductionAdapter({ ...adapterArgs(async () => ({ code: 0 })), driftPath: "C:/x/evil.sql" }));
});

test("backup mode requires separate authorization and verified artifacts", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "dbb-adapter-"));
  try {
    let calls = 0;
    const adapter = createProductionAdapter(adapterArgs(async (_command: string, _args: string[], options: { destination: string }) => {
      calls++;
      await mkdir(options.destination);
      await writeFile(path.join(options.destination, "@.done.json"), "{}");
      await writeFile(path.join(options.destination, "@.json"), "{}");
      return { code: 0 };
    }));
    await assert.rejects(() => adapter.runMode("prepare-backup"), /authorization/);
    assert.equal(calls, 0);
    const result = await adapter.runMode("prepare-backup", { allowBackup: true, backupRoot: root, runId: "test", now: () => new Date(0) });
    assert.equal(result.backup.inventory.length, 2);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("execute mode requires fresh registered-profile evidence and matching explicit approval before starting MySQL Shell", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "dbb-caregiver-execute-"));
  const wrapper = path.join(root, "caregiver-wrapper.sql");
  await writeFile(wrapper, "SELECT 1;\n");
  const migration = getMigrationDefinition("caregiver-support");
  const evidence = {
    target: { worker: "dosebuddy", binding: "HYPERDRIVE", hyperdriveId: "18124332f92a4a538050187dc00e8a84", database: "defaultdb", deploymentId: "d" },
    backup: { done: true, consistent: true, inventoryVerified: true, restoredLocally: true, fingerprintsMatch: true, backupId: "b", fingerprint: "bf" },
    preflight: { schemaIsPreMigration: true, noPartialMigration: true, noDuplicatesOrOrphans: true, noBlockingLocks: true, wrapperVerified: true, stopsOnSqlError: true, fingerprint: "pf" }
  };
  const contextHash = readinessContextHash({ migrationId: migration.id, migrationHash: migration.sha256, ...evidence });
  const approval = { phrase: migration.approvalPhrase, contextHash, sessionId: "session", approvedAt: 100 };
  const wrapperHash = createHash("sha256").update(await readFile(wrapper)).digest("hex").toUpperCase();
  let starts = 0;
  const adapter = createProductionAdapter({
    ...adapterArgs(async () => { starts++; return { code: 0, stdout: "ok" }; }),
    migrationId: migration.id,
    migrationPath: migration.path,
    wrapperPath: wrapper,
    driftPath: String(migration.preflightPath),
    postverifyPath: String(migration.postverifyPath)
  });
  const options = { allowExecute: true, approval, sessionId: "session", now: 101, ...evidence, contextHash, wrapperHash,
    finalCheck: { clean: true, contextHash } };
  await assert.rejects(() => adapter.runMode("execute", { ...options, backup: { ...evidence.backup, fingerprintsMatch: false } }), /Migration gate failed/);
  await assert.rejects(() => adapter.runMode("execute", { ...options, approval: { ...approval, approvedAt: -1_000_000 } }), /stale/);
  assert.equal(starts, 0, "a failed evidence or approval gate must not start a subprocess");
  const result = await adapter.runMode("execute", options);
  assert.equal(result.result.stdout, "ok");
  assert.equal(result.postverify.stdout, "ok");
  assert.equal(starts, 2, "wrapper and post-verification run only after all guards pass");
  await rm(root, { recursive: true, force: true });
});
