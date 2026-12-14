import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { getMigrationDefinition, hashMigrationBytes } from "../scripts/migration/registry.mjs";
import { canonicalMigrationHash, assertReadyForExecution, readinessContextHash } from "../scripts/migration/readiness.mjs";

const evidence = () => ({
  target: { worker: "dosebuddy", binding: "HYPERDRIVE", hyperdriveId: "18124332f92a4a538050187dc00e8a84", database: "defaultdb", deploymentId: "deployment" },
  backup: { done: true, consistent: true, inventoryVerified: true, restoredLocally: true, fingerprintsMatch: true, backupId: "backup", fingerprint: "backup-fingerprint" },
  preflight: { schemaIsPreMigration: true, noPartialMigration: true, noDuplicatesOrOrphans: true, noBlockingLocks: true, wrapperVerified: true, stopsOnSqlError: true, fingerprint: "preflight-fingerprint" }
});

test("registry hashes every migration independently using portable line endings", async () => {
  for (const id of ["canonical", "caregiver-support", "emergency-sharing", "missed-dose-notifications"]) {
    const migration = getMigrationDefinition(id);
    assert.equal(await canonicalMigrationHash(migration.path), migration.sha256, id);
    const source = await readFile(migration.path, "utf8");
    assert.equal(hashMigrationBytes(Buffer.from(source.replace(/\r?\n/g, "\r\n"), "utf8")), migration.sha256, `${id} CRLF`);
    assert.ok(migration.preflightPath instanceof URL);
    assert.ok(migration.postverifyPath instanceof URL);
  }
});

test("caregiver migration approval uses an independent phrase and migration-bound context", () => {
  const migrationId = "caregiver-support";
  const migration = getMigrationDefinition(migrationId);
  const base = { migrationId, migrationHash: migration.sha256, ...evidence() };
  const contextHash = readinessContextHash(base);
  assert.notEqual(contextHash, readinessContextHash({ ...base, migrationId: "canonical", migrationHash: getMigrationDefinition("canonical").sha256 }));
  assert.equal(assertReadyForExecution({
    ...base,
    approval: { phrase: migration.approvalPhrase, contextHash, sessionId: "fresh", approvedAt: 1000 },
    sessionId: "fresh",
    now: 1001
  }), true);
  assert.throws(() => assertReadyForExecution({
    ...base,
    approval: { phrase: getMigrationDefinition("canonical").approvalPhrase, contextHash, sessionId: "fresh", approvedAt: 1000 },
    sessionId: "fresh",
    now: 1001
  }), /explicit final approval/);
});

test("registry rejects unregistered migration names and mismatched caregiver hashes", () => {
  assert.throws(() => getMigrationDefinition("unreviewed"), /unregistered migration/);
  const x = evidence();
  assert.throws(() => readinessContextHash({ migrationId: "caregiver-support", migrationHash: "0".repeat(64), ...x }), /migration hash/);
});
