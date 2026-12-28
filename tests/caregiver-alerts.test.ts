import test from "node:test";
import assert from "node:assert/strict";
import worker from "../cloudflare-worker/index.ts";
import { webPushFixture } from "./web-push-fixture.ts";

function caregiverAlertDb({ eligible = true, subscription }: { eligible?: boolean; subscription: unknown }) {
  let outcome = "NONE";
  let providerStarted = false;
  let providerStatus: number | null = null;
  const candidate = {
    occurrence_id: 41, user_id: 12, relationship_id: 7, caregiver_user_id: 13,
    subscription_id: 22, subscription_data: JSON.stringify(subscription)
  };
  const db: any = {
    async query(sql: string, values: unknown[] = []) {
      if (sql.includes("UPDATE caregiver_alert_attempts SET outcome=IF")) return [{ affectedRows: 0 }, undefined];
      if (sql.includes("SELECT o.id AS occurrence_id,o.user_id,r.id AS relationship_id")) {
        assert.match(sql, /o\.state='MISSED'/);
        assert.match(sql, /o\.scheduled_at_utc<=\?/);
        assert.match(sql, /o\.scheduled_at_utc>\?/);
        assert.equal(values.length, 2, "caregiver push scans only the recent missed-alert window");
        assert.match(sql, /r\.status='ACTIVE'/);
        assert.match(sql, /r\.receive_missed_dose_alerts=1/);
        assert.match(sql, /ps\.active=1/);
        return [outcome === "NONE" || outcome === "RETRY" ? [candidate] : [], undefined];
      }
      if (sql.startsWith("INSERT IGNORE INTO caregiver_alert_attempts")) {
        if (outcome !== "NONE") return [{ affectedRows: 0 }, undefined];
        outcome = "CLAIMED"; return [{ affectedRows: 1 }, undefined];
      }
      if (sql.includes("UPDATE caregiver_alert_attempts SET outcome='CLAIMED'")) return [{ affectedRows: 0 }, undefined];
      if (sql.includes("SELECT o.id FROM dose_occurrences o JOIN medications")) {
        assert.deepEqual(values.slice(0, 5), [7, 13, 22, 41, 12]);
        assert.equal(typeof values[5], "string");
        assert.match(sql, /o\.state='MISSED'/);
        assert.match(sql, /r\.status='ACTIVE'/);
        assert.match(sql, /r\.receive_missed_dose_alerts=1/);
        assert.match(sql, /ps\.active=1/);
        return [eligible ? [{ id: 41 }] : [], undefined];
      }
      if (sql.includes("SET dispatch_started_at=NOW(3)")) { providerStarted = true; return [{ affectedRows: 1 }, undefined]; }
      if (sql.includes("SET outcome='FAILED',error_category='eligibility-changed'")) { outcome = "FAILED"; return [{ affectedRows: 1 }, undefined]; }
      if (sql.includes("UPDATE caregiver_alert_attempts SET outcome=?,provider_status=?")) {
        assert.equal(providerStarted, true);
        outcome = String(values[0]); providerStatus = values[1] as number | null;
        return [{ affectedRows: 1 }, undefined];
      }
      throw new Error(`Unexpected caregiver alert SQL: ${sql}`);
    },
    async beginTransaction() {}, async commit() {}, async rollback() {}, async end() {},
    snapshot: () => ({ outcome, providerStarted, providerStatus })
  };
  return db;
}

test("caregiver missed-dose scheduler checks current grant and records one provider-accepted generic push", async () => {
  const fixture = await webPushFixture();
  const db = caregiverAlertDb({ subscription: fixture.subscription });
  const originalFetch = globalThis.fetch;
  let providerCalls = 0;
  globalThis.fetch = async () => { providerCalls++; return new Response(null, { status: 201 }); };
  try {
    const env = { ...fixture.env, TEST_DB_FACTORY: async () => db } as any;
    await worker.processCaregiverMissedAlerts(env, new Date("2026-10-01T10:31:00Z"));
    await worker.processCaregiverMissedAlerts(env, new Date("2026-10-01T10:32:00Z"));
    assert.equal(providerCalls, 1, "same occurrence/relationship/subscription must not dispatch twice");
    assert.deepEqual(db.snapshot(), { outcome: "SENT", providerStarted: true, providerStatus: 201 });
  } finally { globalThis.fetch = originalFetch; }
});

test("caregiver missed-dose alert is suppressed when the final locked eligibility check fails", async () => {
  const fixture = await webPushFixture();
  const db = caregiverAlertDb({ eligible: false, subscription: fixture.subscription });
  const originalFetch = globalThis.fetch;
  let providerCalls = 0;
  globalThis.fetch = async () => { providerCalls++; return new Response(null, { status: 201 }); };
  try {
    await worker.processCaregiverMissedAlerts({ ...fixture.env, TEST_DB_FACTORY: async () => db } as any, new Date("2026-10-01T10:31:00Z"));
    assert.equal(providerCalls, 0);
    assert.equal(db.snapshot().outcome, "FAILED");
    assert.equal(db.snapshot().providerStarted, false);
  } finally { globalThis.fetch = originalFetch; }
});
