import { MISSED_PUSH_WINDOW_MS, missedNotificationBody, notificationEventId, type DeliveryOccurrence } from "./notification-delivery.ts";

type Db = {
  query(sql: string, values?: unknown[]): Promise<[any, unknown]>;
  beginTransaction(): Promise<void>;
  commit(): Promise<void>;
  rollback(): Promise<void>;
};

/** An app-open reconciliation may record an old miss without waking devices hours later. */
export function historicalMissedDose(scheduledAtMs: number, nowMs = Date.now()): boolean {
  return Number.isFinite(scheduledAtMs) && nowMs - scheduledAtMs >= MISSED_PUSH_WINDOW_MS;
}

/** Called in the same transaction as a new MISSED transition. The unique event
 * key makes concurrent processing and all three missed-dose entry points agree. */
export async function createMissedNotification(db: Db, event: DeliveryOccurrence, name: string, dosage: string, historical = false): Promise<void> {
  if (event.eventType !== "MISSED") return;
  const outcome = historical ? "HISTORICAL" : "PENDING";
  await db.query(
    `INSERT IGNORE INTO missed_notifications
      (event_id,user_id,occurrence_id,title,body,local_date,local_time,created_at,push_outcome)
     VALUES (?,?,?,'Medicine Missed',?,?,?,UTC_TIMESTAMP(3),?)`,
    [notificationEventId(event), event.userId, event.occurrenceId,
      missedNotificationBody(name, dosage, event.localDate, event.localTime), event.localDate, event.localTime, outcome]
  );
}

export interface MissedPushClaim {
  eventId: string;
  token: string;
  subscription: { id: number; subscription_data: string };
}

/** The history row is the one-per-event delivery gate. A new device can never
 * claim a previously SENT, UNCERTAIN, or historical notification. */
export async function claimMissedPush(db: Db, eventId: string): Promise<MissedPushClaim | null> {
  await db.beginTransaction();
  try {
    const [rows] = await db.query(
      `SELECT id,user_id,push_outcome,push_attempt_count,push_next_attempt_at,
      push_lease_expires_at,push_dispatch_started_at,
      (push_lease_expires_at>UTC_TIMESTAMP(3)) AS lease_live,
      (push_next_attempt_at>UTC_TIMESTAMP(3)) AS retry_wait
       FROM missed_notifications WHERE event_id=? FOR UPDATE`, [eventId]);
    const row = rows[0];
    if (!row) { await db.commit(); return null; }
    if (["SENT", "UNCERTAIN", "FAILED", "NO_SUBSCRIPTION", "HISTORICAL"].includes(row.push_outcome)) {
      await db.commit(); return null;
    }
    if (row.push_outcome === "CLAIMED") {
      if (Number(row.lease_live) === 1) {
        await db.commit(); return null;
      }
      if (row.push_dispatch_started_at) {
        await db.query("UPDATE missed_notifications SET push_outcome='UNCERTAIN',push_next_attempt_at=NULL WHERE id=?", [row.id]);
        await db.commit(); return null;
      }
    }
    if (row.push_outcome === "RETRY" && Number(row.retry_wait) === 1) {
      await db.commit(); return null;
    }
    if (Number(row.push_attempt_count) >= 3) {
      await db.query("UPDATE missed_notifications SET push_outcome='FAILED',push_next_attempt_at=NULL WHERE id=?", [row.id]);
      await db.commit(); return null;
    }
    // Honor outcomes written by an earlier Worker build before this global gate
    // was installed. An uncertain provider result is not safe to repeat.
    const [prior] = await db.query(
      `SELECT outcome FROM push_delivery_attempts WHERE event_id=?
       AND (outcome IN ('SENT','UNCERTAIN') OR (outcome='CLAIMED' AND dispatch_started_at IS NOT NULL))
       ORDER BY FIELD(outcome,'SENT','UNCERTAIN','CLAIMED') LIMIT 1`, [eventId]);
    if (prior.length) {
      await db.query("UPDATE missed_notifications SET push_outcome=?,push_next_attempt_at=NULL WHERE id=?",
        [prior[0].outcome === "SENT" ? "SENT" : "UNCERTAIN", row.id]);
      await db.commit(); return null;
    }
    const [subscriptions] = await db.query(
      `SELECT ps.id,ps.subscription_data FROM push_subscriptions ps
       LEFT JOIN push_delivery_attempts a ON a.event_id=? AND a.subscription_id=ps.id
       WHERE ps.user_id=? AND ps.active=1
         AND (a.id IS NULL OR (a.outcome='RETRY' AND a.next_attempt_at<=NOW(3)))
       ORDER BY ps.id LIMIT 1`, [eventId, row.user_id]);
    if (!subscriptions.length) {
      const [remaining] = await db.query(
        "SELECT id FROM push_delivery_attempts WHERE event_id=? AND (outcome='CLAIMED' OR (outcome='RETRY' AND next_attempt_at>NOW(3))) LIMIT 1", [eventId]);
      await db.query("UPDATE missed_notifications SET push_outcome=?,push_next_attempt_at=IF(?='RETRY',DATE_ADD(UTC_TIMESTAMP(3),INTERVAL 5 MINUTE),NULL) WHERE id=?",
        [remaining.length ? "RETRY" : "NO_SUBSCRIPTION", remaining.length ? "RETRY" : "", row.id]);
      await db.commit(); return null;
    }
    const token = crypto.randomUUID();
    await db.query(
      `UPDATE missed_notifications SET push_outcome='CLAIMED',push_subscription_id=?,push_claim_token=?,
         push_attempt_count=push_attempt_count+1,push_next_attempt_at=NULL,push_dispatch_started_at=NULL,
         push_lease_expires_at=DATE_ADD(UTC_TIMESTAMP(3),INTERVAL 2 MINUTE) WHERE id=?`,
      [subscriptions[0].id, token, row.id]);
    await db.commit();
    return { eventId, token, subscription: subscriptions[0] };
  } catch (error) {
    await db.rollback();
    throw error;
  }
}

export async function startMissedPush(db: Db, claim: MissedPushClaim): Promise<boolean> {
  const [result] = await db.query(
    `UPDATE missed_notifications SET push_dispatch_started_at=UTC_TIMESTAMP(3)
     WHERE event_id=? AND push_claim_token=? AND push_subscription_id=? AND push_outcome='CLAIMED'
       AND push_lease_expires_at>UTC_TIMESTAMP(3)`, [claim.eventId, claim.token, claim.subscription.id]);
  return Number(result.affectedRows) === 1;
}

export async function finishMissedPush(db: Db, claim: MissedPushClaim, outcome: "SENT" | "RETRY" | "FAILED" | "UNCERTAIN"): Promise<void> {
  await db.query(
    `UPDATE missed_notifications SET push_outcome=?,push_lease_expires_at=NULL,
       push_next_attempt_at=IF(?='RETRY',DATE_ADD(UTC_TIMESTAMP(3),INTERVAL 5 MINUTE),NULL)
     WHERE event_id=? AND push_claim_token=? AND push_subscription_id=? AND push_outcome='CLAIMED'`,
    [outcome, outcome, claim.eventId, claim.token, claim.subscription.id]);
}

/** Summarize per-device push_delivery_attempts for the history UI. The attempt
 * ledger remains the source of truth; this legacy single-subscription summary
 * must never gate delivery to another active device. */
export async function summarizeMissedPush(db: Db, eventId: string): Promise<void> {
  const [rows] = await db.query(
    `SELECT COUNT(*) AS attempts,
       SUM(outcome='SENT') AS sent,
       SUM(outcome='RETRY') AS retry,
       SUM(outcome='CLAIMED') AS claimed,
       SUM(outcome='UNCERTAIN') AS uncertain,
       MIN(CASE WHEN outcome='RETRY' THEN next_attempt_at ELSE NULL END) AS retry_at,
       MIN(CASE WHEN outcome='CLAIMED' THEN lease_expires_at ELSE NULL END) AS claim_at
     FROM push_delivery_attempts WHERE event_id=?`, [eventId]);
  const row = rows[0] || {};
  const outcome = Number(row.retry) || Number(row.claimed) ? "RETRY"
    : Number(row.sent) ? "SENT"
    : Number(row.uncertain) ? "UNCERTAIN"
    : Number(row.attempts) ? "FAILED" : "NO_SUBSCRIPTION";
  await db.query(
    `UPDATE missed_notifications SET push_outcome=?,push_next_attempt_at=?,
       push_lease_expires_at=NULL,push_claim_token=NULL,push_subscription_id=NULL
     WHERE event_id=? AND push_outcome<>'HISTORICAL'`,
    [outcome, outcome === "RETRY" ? row.retry_at ?? row.claim_at ?? null : null, eventId]);
}
