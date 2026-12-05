import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { getMigrationDefinition, hashMigrationBytes } from "./registry.mjs";

export const CANONICAL_MIGRATION_SHA256 = getMigrationDefinition("canonical").sha256;
export const FINAL_APPROVAL_PHRASE = getMigrationDefinition("canonical").approvalPhrase;

function requiredString(value, label) {
  if (typeof value !== "string" || value.length === 0) throw new Error(`Migration gate failed: ${label} is missing.`);
  return value;
}

/**
 * Produces a non-secret identity for the exact evidence reviewed in one run.
 * A human approval must quote this value; it is not a signature and cannot
 * replace an authenticated operator or a live target query.
 */
export function readinessContextHash({ migrationId = "canonical", migrationHash, target, backup, preflight }) {
  assertMigrationHash(migrationId, migrationHash);
  assertProductionTarget(target);
  assertBackupEvidence(backup);
  assertPreflight(preflight);
  const material = JSON.stringify({
    migrationHash,
    migrationId,
    target: {
      worker: target.worker,
      binding: target.binding,
      hyperdriveId: target.hyperdriveId,
      database: target.database,
      deploymentId: requiredString(target.deploymentId, "target deployment identity")
    },
    backup: {
      backupId: requiredString(backup.backupId, "backup identity"),
      fingerprint: requiredString(backup.fingerprint, "backup fingerprint")
    },
    preflight: {
      fingerprint: requiredString(preflight.fingerprint, "preflight fingerprint")
    }
  });
  return createHash("sha256").update(material).digest("hex").toUpperCase();
}

export async function canonicalMigrationHash(path) {
  return hashMigrationBytes(await readFile(path));
}

export function assertCanonicalMigration(hash) {
  assertMigrationHash("canonical", hash);
}

export function assertMigrationHash(migrationId, hash) {
  const migration = getMigrationDefinition(migrationId);
  if (hash !== migration.sha256) {
    throw new Error(`Migration gate failed: ${migrationId} migration hash does not match its registered file.`);
  }
}

export function assertProductionTarget(target) {
  if (!target || target.worker !== "dosebuddy" || target.binding !== "HYPERDRIVE" || target.hyperdriveId !== "18124332f92a4a538050187dc00e8a84" || target.database !== "defaultdb") {
    throw new Error("Migration gate failed: deployed Worker or Hyperdrive target is not the reviewed DoseBuddy target.");
  }
}

export function assertBackupEvidence(backup) {
  if (!backup?.done || !backup?.consistent || !backup?.inventoryVerified || !backup?.restoredLocally || !backup?.fingerprintsMatch) {
    throw new Error("Migration gate failed: a fresh, consistent backup and matching local restore are required.");
  }
}

export function assertPreflight(preflight) {
  if (!preflight?.schemaIsPreMigration || !preflight?.noPartialMigration || !preflight?.noDuplicatesOrOrphans || !preflight?.noBlockingLocks || !preflight?.wrapperVerified || !preflight?.stopsOnSqlError) {
    throw new Error("Migration gate failed: preflight did not establish a safe migration boundary.");
  }
}

export function assertFreshFinalApproval(approval, { migrationId = "canonical", sessionId, contextHash, now = Date.now(), maxAgeMs = 10 * 60_000 } = {}) {
  const expectedPhrase = getMigrationDefinition(migrationId).approvalPhrase;
  if (!approval || approval.phrase !== expectedPhrase || !sessionId || approval.sessionId !== sessionId || !Number.isFinite(approval.approvedAt) || !contextHash || approval.contextHash !== contextHash) {
    throw new Error("Migration gate failed: explicit final approval for this session is required.");
  }
  if (approval.approvedAt > now || now - approval.approvedAt > maxAgeMs) {
    throw new Error("Migration gate failed: final approval is stale or has an invalid timestamp.");
  }
}

export function assertReadyForExecution({ migrationId = "canonical", migrationHash, target, backup, preflight, approval, sessionId, now }) {
  const contextHash = readinessContextHash({ migrationId, migrationHash, target, backup, preflight });
  assertFreshFinalApproval(approval, { migrationId, sessionId, contextHash, now });
  return true;
}
