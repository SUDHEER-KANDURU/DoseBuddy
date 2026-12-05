import test from "node:test";
import assert from "node:assert/strict";
import { runControlledMigration } from "../scripts/migration/orchestrator.mjs";
import { CANONICAL_MIGRATION_SHA256, FINAL_APPROVAL_PHRASE, readinessContextHash } from "../scripts/migration/readiness.mjs";
import { getMigrationDefinition } from "../scripts/migration/registry.mjs";
const e = () => ({ target:{worker:"dosebuddy",binding:"HYPERDRIVE",hyperdriveId:"18124332f92a4a538050187dc00e8a84",database:"defaultdb",deploymentId:"d"}, backup:{done:true,consistent:true,inventoryVerified:true,restoredLocally:true,fingerprintsMatch:true,backupId:"b",fingerprint:"bf"}, preflight:{schemaIsPreMigration:true,noPartialMigration:true,noDuplicatesOrOrphans:true,noBlockingLocks:true,wrapperVerified:true,stopsOnSqlError:true,fingerprint:"pf"} });
function setup(change:any={}) { const x=e(), contextHash=readinessContextHash({migrationHash:CANONICAL_MIGRATION_SHA256,...x}); let starts=0; const gates={migrationPath:new URL("../database-migrations.sql",import.meta.url),verifyWrapper:async()=>({verified:true,migrationHash:CANONICAL_MIGRATION_SHA256,wrapperHash:"A".repeat(64)}),verifyTarget:async()=>x.target,verifyFreshBackupAndRestore:async()=>x.backup,verifyPreflight:async()=>x.preflight,verifyDriftAndLocksAgain:async()=>({clean:true,contextHash}),...change}; return {gates,get starts(){return starts},runWrapper:async()=>{starts++;return {ok:true}},runPostVerify:async()=>({ok:true})}; }
test("orchestrator starts wrapper only after every gate and approval",async()=>{const s=setup();await runControlledMigration({...s,approve:async({contextHash,sessionId}:any)=>({phrase:FINAL_APPROVAL_PHRASE,contextHash,sessionId,approvedAt:100}),now:101});assert.equal(s.starts,1)});
test("orchestrator never starts wrapper for missing approval, wrong target, wrapper failure, or changed final context",async()=>{for(const change of [{approve:async()=>undefined},{gates:{...setup().gates,verifyTarget:async()=>({...e().target,database:"wrong"})}},{gates:{...setup().gates,verifyWrapper:async()=>({verified:false})}},{gates:{...setup().gates,verifyDriftAndLocksAgain:async()=>({clean:true,contextHash:"old"})}}]){const s=setup();const args={...s,...change,approve:(change as any).approve??(async({contextHash,sessionId}:any)=>({phrase:FINAL_APPROVAL_PHRASE,contextHash,sessionId,approvedAt:100})),now:101};await assert.rejects(()=>runControlledMigration(args as any));assert.equal(s.starts,0)}});

test("orchestrator runs caregiver profile only after its distinct approval and registered hash", async () => {
  const migration = getMigrationDefinition("caregiver-support");
  const x = e();
  const contextHash = readinessContextHash({ migrationId: migration.id, migrationHash: migration.sha256, ...x });
  let starts = 0;
  const s = {
    gates: {
      migrationPath: migration.path,
      verifyWrapper: async (input: any) => { assert.equal(input.migrationId, migration.id); return { verified: true, migrationHash: migration.sha256, wrapperHash: "B".repeat(64) }; },
      verifyTarget: async () => x.target,
      verifyFreshBackupAndRestore: async () => x.backup,
      verifyPreflight: async () => x.preflight,
      verifyDriftAndLocksAgain: async () => ({ clean: true, contextHash })
    },
    approve: async (input: any) => {
      assert.equal(input.migrationId, migration.id);
      assert.equal(input.approvalPhrase, migration.approvalPhrase);
      return { phrase: input.approvalPhrase, contextHash: input.contextHash, sessionId: input.sessionId, approvedAt: 100 };
    },
    runWrapper: async (input: any) => { starts++; assert.equal(input.migrationId, migration.id); return { ok: true }; },
    runPostVerify: async (input: any) => { assert.equal(String(input.postverifyPath), String(migration.postverifyPath)); return { ok: true }; },
    now: 101
  };
  await runControlledMigration({ ...s, migrationId: migration.id });
  assert.equal(starts, 1);
});
