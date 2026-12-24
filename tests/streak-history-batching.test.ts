import test from "node:test";
import assert from "node:assert/strict";
import { archiveUserMedicationDoses } from "../cloudflare-worker/streak-history.ts";

test("time-zone history archive uses two set-based writes for any medicine count", async () => {
  const calls: Array<[string, unknown[]]> = [];
  const db = {
    async query(sql: string, values: unknown[] = []) {
      calls.push([sql, values]);
      return [{ affectedRows: 3 }];
    }
  };
  await archiveUserMedicationDoses(db as any, 17, "Asia/Kolkata", "2026-10-11");
  assert.equal(calls.length, 2);
  assert.match(calls[0][0], /INSERT INTO streak_dose_history[\s\S]*JOIN medications m[\s\S]*m.user_id=o.user_id/);
  assert.match(calls[1][0], /INSERT INTO streak_legacy_evidence[\s\S]*JOIN medications m[\s\S]*m.user_id=l.marker_user_id/);
  assert.deepEqual(calls.map(([, values]) => values), [
    ["Asia/Kolkata", 17, "2026-10-11"],
    ["Asia/Kolkata", 17, "2026-10-11"]
  ]);
});
