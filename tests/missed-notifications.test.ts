import test from "node:test";
import assert from "node:assert/strict";
import { claimMissedPush, createMissedNotification, finishMissedPush, historicalMissedDose, startMissedPush } from "../cloudflare-worker/missed-notifications.ts";
import { missedNotificationBody } from "../cloudflare-worker/notification-delivery.ts";

const event = { occurrenceId: 41, medicationId: 7, userId: 9, scheduleVersion: 2,
  localDate: "2026-12-14", localTime: "09:00", eventType: "MISSED" as const };
const eventId = "MISSED:9:7:2:2026-12-14:09:00";

function gateDb(initial: "PENDING" | "RETRY" | "CLAIMED" | "SENT" | "UNCERTAIN" | "HISTORICAL" = "PENDING") {
  const row: any = { id: 1, user_id: 9, push_outcome: initial, push_attempt_count: 0,
    lease_live: 0, retry_wait: 0, push_dispatch_started_at: null, push_subscription_id: null };
  const subscriptions: Array<{ id: number; subscription_data: string }> = [];
  const attempts: Array<{ outcome: string; dispatch_started_at?: string }> = [];
  const writes: Array<{ sql: string; values: unknown[] }> = [];
  const db: any = {
    async query(sql: string, values: unknown[] = []) {
      writes.push({ sql, values });
      if (sql.includes("FROM missed_notifications WHERE event_id=? FOR UPDATE")) return [[{ ...row }], undefined];
      if (sql.includes("FROM push_delivery_attempts WHERE event_id=?") && sql.includes("FIELD(outcome")) {
        return [attempts.filter(a => a.outcome === "SENT" || a.outcome === "UNCERTAIN" || (a.outcome === "CLAIMED" && a.dispatch_started_at)), undefined];
      }
      if (sql.includes("FROM push_delivery_attempts WHERE event_id=?")) return [attempts.filter(a => a.outcome === "RETRY" || a.outcome === "CLAIMED"), undefined];
      if (sql.includes("FROM push_subscriptions ps")) return [subscriptions.filter(s => !attempts.some(a => a.outcome === "SENT" && s.id === row.push_subscription_id)).slice(0, 1), undefined];
      if (sql.startsWith("UPDATE missed_notifications SET push_outcome='CLAIMED'")) {
        row.push_outcome = "CLAIMED"; row.push_subscription_id = values[0]; row.push_claim_token = values[1]; row.push_attempt_count++;
        row.lease_live = 1;
        return [{ affectedRows: 1 }, undefined];
      }
      if (sql.startsWith("UPDATE missed_notifications SET push_dispatch_started_at")) {
        row.push_dispatch_started_at = "started"; return [{ affectedRows: 1 }, undefined];
      }
      if (sql.startsWith("UPDATE missed_notifications SET push_outcome=?")) {
        row.push_outcome = values[0]; return [{ affectedRows: 1 }, undefined];
      }
      if (sql.startsWith("UPDATE missed_notifications SET push_outcome='UNCERTAIN'")) {
        row.push_outcome = "UNCERTAIN"; return [{ affectedRows: 1 }, undefined];
      }
      if (sql.startsWith("UPDATE missed_notifications SET push_outcome='FAILED'")) {
        row.push_outcome = "FAILED"; return [{ affectedRows: 1 }, undefined];
      }
      if (sql.startsWith("INSERT IGNORE INTO missed_notifications")) return [{ affectedRows: 1 }, undefined];
      throw new Error(`Unexpected SQL: ${sql}`);
    },
    async beginTransaction() {}, async commit() {}, async rollback() {}
  };
  return { db, row, subscriptions, attempts, writes };
}

test("missed record uses the stable occurrence event and snapshots medicine details", async () => {
  const { db, writes } = gateDb();
  await createMissedNotification(db, event, "Paracetamol", "500 mg");
  const insert = writes.find(w => w.sql.startsWith("INSERT IGNORE INTO missed_notifications"));
  assert.equal(insert?.values[0], eventId);
  assert.equal(insert?.values[1], 9);
  assert.equal(insert?.values[2], 41);
  assert.equal(insert?.values[3], "You missed Paracetamol — 500 mg, scheduled for 9:00 AM on 2026-12-14.");
  assert.equal(insert?.values[6], "PENDING");
  assert.equal(missedNotificationBody("Paracetamol", "500 mg", "2026-12-14", "21:00"),
    "You missed Paracetamol — 500 mg, scheduled for 9:00 PM on 2026-12-14.");
});

test("late app-open reconciliation records a miss without queuing a stale push", async () => {
  const now = Date.parse("2026-12-28T12:00:00Z");
  assert.equal(historicalMissedDose(now - 61 * 60_000, now), false);
  assert.equal(historicalMissedDose(now - 3 * 60 * 60_000, now), true);
  const { db, writes } = gateDb();
  await createMissedNotification(db, event, "Synthetic", "1", true);
  assert.equal(writes[0].values[6], "HISTORICAL");
  assert.equal(await claimMissedPush(gateDb("HISTORICAL").db, eventId), null);
});

test("one missed event claims one device and never replays after provider acceptance", async () => {
  const { db, row, subscriptions } = gateDb();
  subscriptions.push({ id: 1, subscription_data: "first" }, { id: 2, subscription_data: "second" });
  const claim = await claimMissedPush(db, eventId);
  assert.equal(claim?.subscription.id, 1);
  assert.equal(await claimMissedPush(db, eventId), null, "another device cannot claim an in-flight event");
  assert.equal(await startMissedPush(db, claim!), true);
  await finishMissedPush(db, claim!, "SENT");
  assert.equal(row.push_outcome, "SENT");
  subscriptions.push({ id: 3, subscription_data: "login on another device" });
  assert.equal(await claimMissedPush(db, eventId), null, "login, refresh, or another subscription cannot replay SENT");
});

test("no subscription at transition and historical events never replay on later login", async () => {
  const none = gateDb();
  assert.equal(await claimMissedPush(none.db, eventId), null);
  assert.equal(none.row.push_outcome, "NO_SUBSCRIPTION");
  none.subscriptions.push({ id: 4, subscription_data: "later" });
  assert.equal(await claimMissedPush(none.db, eventId), null);
  const historical = gateDb("HISTORICAL");
  historical.subscriptions.push({ id: 5, subscription_data: "later" });
  assert.equal(await claimMissedPush(historical.db, eventId), null);
});

test("uncertain provider outcomes and expired started leases are never resent", async () => {
  const uncertain = gateDb("UNCERTAIN");
  uncertain.subscriptions.push({ id: 1, subscription_data: "one" });
  assert.equal(await claimMissedPush(uncertain.db, eventId), null);
  const expired = gateDb("CLAIMED");
  expired.row.push_dispatch_started_at = "started";
  expired.subscriptions.push({ id: 1, subscription_data: "one" });
  assert.equal(await claimMissedPush(expired.db, eventId), null);
  assert.equal(expired.row.push_outcome, "UNCERTAIN");
});

test("a failed provider response remains retryable only when its wait has elapsed", async () => {
  const retry = gateDb("RETRY");
  retry.subscriptions.push({ id: 1, subscription_data: "one" });
  retry.row.retry_wait = 1;
  assert.equal(await claimMissedPush(retry.db, eventId), null);
  retry.row.retry_wait = 0;
  const claim = await claimMissedPush(retry.db, eventId);
  assert.ok(claim);
  await finishMissedPush(retry.db, claim!, "RETRY");
  assert.equal(retry.row.push_outcome, "RETRY");
  retry.row.push_attempt_count = 3;
  assert.equal(await claimMissedPush(retry.db, eventId), null);
  assert.equal(retry.row.push_outcome, "FAILED");
});
