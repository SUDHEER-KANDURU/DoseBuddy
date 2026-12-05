import { randomUUID } from "node:crypto";
import { assertReadyForExecution, canonicalMigrationHash, readinessContextHash, assertMigrationHash } from "./readiness.mjs";
import { getMigrationDefinition } from "./registry.mjs";

/**
 * Dependency-injected production runner. This module deliberately has no
 * credentials, URLs, or subprocess defaults: callers must provide fresh
 * read-only evidence and an explicit execution function.
 */
export async function runControlledMigration({ migrationId = "canonical", gates, approve, runWrapper, runPostVerify, now = Date.now() }) {
  const migration = getMigrationDefinition(migrationId);
  const migrationHash = await canonicalMigrationHash(gates.migrationPath);
  assertMigrationHash(migrationId, migrationHash);
  const wrapper = await gates.verifyWrapper({ migrationId, migrationPath: gates.migrationPath, migrationHash });
  if (!wrapper?.verified || wrapper.migrationHash !== migrationHash || !/^[A-F0-9]{64}$/.test(wrapper.wrapperHash ?? "")) throw new Error("Migration gate failed: wrapper verification failed.");
  const target = await gates.verifyTarget();
  const backup = await gates.verifyFreshBackupAndRestore();
  const preflight = await gates.verifyPreflight();
  const contextHash = readinessContextHash({ migrationId, migrationHash, target, backup, preflight });
  const sessionId = randomUUID();
  const approval = await approve({ migrationId, approvalPhrase: migration.approvalPhrase, contextHash, sessionId, expiresAt: now + 10 * 60_000 });
  assertReadyForExecution({ migrationId, migrationHash, target, backup, preflight, approval, sessionId, now });
  const finalCheck = await gates.verifyDriftAndLocksAgain();
  if (!finalCheck?.clean || finalCheck.contextHash !== contextHash) throw new Error("Migration gate failed: target drifted or locks changed after approval.");
  const token = randomUUID();
  const result = await runWrapper({ migrationId, migrationPath: gates.migrationPath, migrationHash, target, backup, preflight,
    approval, sessionId, finalCheck, wrapperHash: wrapper.wrapperHash, token, contextHash });
  if (!result?.ok) throw new Error("Migration wrapper failed; post-verification was not started.");
  const post = await runPostVerify({ migrationId, postverifyPath: migration.postverifyPath, contextHash });
  if (!post?.ok) throw new Error("Migration completed but post-verification failed.");
  return { contextHash, migrationHash };
}
