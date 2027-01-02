export type NotificationEventType = "REMINDER" | "MISSED";
import { serverText } from "./server-localization.ts";
export type DeliveryOutcome = "CLAIMED" | "SENT" | "RETRY" | "EXPIRED" | "OBSOLETE" | "FAILED" | "UNCERTAIN";

export interface DeliveryOccurrence {
  occurrenceId: number;
  medicationId: number;
  userId: number;
  scheduleVersion: number;
  localDate: string;
  localTime: string;
  eventType: NotificationEventType;
  snoozeUntil?: string | null;
  /** UTC instant stored with the occurrence, used to prevent late queued reminders. */
  scheduledAtUtc?: Date | string | null;
}

export interface DeliveryClaim {
  eventId: string;
  subscriptionId: number;
  token: string;
  version: number;
}

export interface DeliveryAttempt extends DeliveryClaim {
  occurrenceId: number;
  medicationId: number;
  userId: number;
  scheduleVersion: number;
  localDate: string;
  localTime: string;
  eventType: NotificationEventType;
}

export interface DoseNotificationDetails {
  medicationName: string;
  dosage: string;
}

export const DELIVERY_LEASE_SECONDS = 120;
export const DELIVERY_MAX_RETRIES = 3;
export const REMINDER_PROVIDER_TTL_SECONDS = 30 * 60;
export const REMINDER_ACTION_WINDOW_MS = 60 * 60_000;
export const MISSED_PUSH_WINDOW_MS = 2 * 60 * 60_000;

function parseUtcInstant(value: Date | string | null | undefined): number | null {
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.getTime() : null;
  if (typeof value !== "string" || !value.trim()) return null;
  const raw = value.trim();
  const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(raw)
    ? `${raw.replace(" ", "T")}Z`
    : /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(raw) && !/(?:Z|[+-]\d{2}:\d{2})$/i.test(raw)
      ? `${raw}Z`
      : raw;
  const parsed = Date.parse(normalized);
  return Number.isFinite(parsed) ? parsed : null;
}

/** Provider and service-worker expiry share the same dose-action deadline. */
export function reminderExpiresAt(event: DeliveryOccurrence, nowMs = Date.now()): number {
  const scheduledAt = parseUtcInstant(event.scheduledAtUtc);
  if (scheduledAt === null) return nowMs + REMINDER_PROVIDER_TTL_SECONDS * 1000;
  const snoozeUntil = parseUtcInstant(event.snoozeUntil);
  const deadline = Math.max(scheduledAt, snoozeUntil ?? scheduledAt) + REMINDER_ACTION_WINDOW_MS;
  return Math.min(nowMs + REMINDER_PROVIDER_TTL_SECONDS * 1000, deadline);
}

export function reminderTtlSeconds(event: DeliveryOccurrence, nowMs = Date.now()): number {
  return Math.floor((reminderExpiresAt(event, nowMs) - nowMs) / 1000);
}

/** A missed alert is useful shortly after the one-hour grace period, not hours later. */
export function missedTtlSeconds(event: DeliveryOccurrence, nowMs = Date.now()): number {
  const scheduledAt = parseUtcInstant(event.scheduledAtUtc);
  if (scheduledAt === null) return REMINDER_PROVIDER_TTL_SECONDS;
  return Math.max(0, Math.min(REMINDER_PROVIDER_TTL_SECONDS,
    Math.floor((scheduledAt + MISSED_PUSH_WINDOW_MS - nowMs) / 1000)));
}

type QueryDb = { query(sql: string, values: unknown[]): Promise<[any, unknown]> };

export function notificationEventId(event: DeliveryOccurrence): string {
  const base = [event.eventType, event.userId, event.medicationId, event.scheduleVersion, event.localDate, event.localTime].join(":");
  return event.eventType === "REMINDER" && event.snoozeUntil ? `${base}:SNOOZE:${event.snoozeUntil}` : base;
}

/** Canonical OS-level notification `tag` shared by the foreground and background paths.
 * Derived only from dose identity (user, medication, local date, HH:MM) so it is
 * schedule-version- and event-type-INDEPENDENT. The browser coalesces notifications
 * that share this tag, so the foreground local notification and the background push for
 * the same dose must produce a byte-identical string. The frontend keeps an identical
 * copy in `DoseBuddy_frontend/dose-tag.js`; `tests/notification-dedup.test.ts` is the
 * contract that keeps the two in lockstep. */
export function canonicalDoseTag(userId: number, medicationId: number, localDate: string, localTime: string): string {
  return `dose-${userId}-${medicationId}-${localDate}-${String(localTime).slice(0, 5).replace(":", "")}`;
}

export function missedNotificationBody(name: string, dosage: string, date: string, time: string, language: unknown = "en"): string {
  const [hours, minutes] = time.slice(0, 5).split(":").map(Number);
  const displayTime = Number.isFinite(hours) && Number.isFinite(minutes)
    ? `${hours % 12 || 12}:${String(minutes).padStart(2, "0")} ${hours < 12 ? "AM" : "PM"}` : time;
  return serverText("notifications.missedDoseBody", language, { name: name.slice(0, 150), dosage: dosage.slice(0, 100), time: displayTime, date });
}

export function reminderNotificationBody(name: string, dosage: string, time: string, language: unknown = "en"): string {
  const [hours, minutes] = time.slice(0, 5).split(":").map(Number);
  const displayTime = Number.isFinite(hours) && Number.isFinite(minutes)
    ? `${hours % 12 || 12}:${String(minutes).padStart(2, "0")} ${hours < 12 ? "AM" : "PM"}` : time;
  return serverText("notifications.doseReminderBody", language, { name: name.slice(0, 150), dosage: dosage.slice(0, 100), time: displayTime });
}

/** Build the Web Push payload without asset URLs the frontend does not ship.
 * The service worker supplies its bundled fallback icon and badge when omitted.
 */
export function buildDoseNotificationPayload(event: DeliveryOccurrence, dose: DoseNotificationDetails, language: unknown = "en") {
  const eventId = notificationEventId(event);
  const tag = canonicalDoseTag(event.userId, event.medicationId, event.localDate, event.localTime);
  if (event.eventType === "REMINDER") {
    return {
      title: serverText("notifications.doseReminderTitle", language),
      body: reminderNotificationBody(dose.medicationName, dose.dosage, event.localTime, language),
      tag,
      data: { type: "dose-reminder", doseId: eventId, userId: event.userId, medicationId: event.medicationId, url: "/" },
      expiresAt: reminderExpiresAt(event),
      timestamp: Date.now(),
      requireInteraction: true
    };
  }
  return {
    expiresAt: Date.now() + 86400000,
    title: serverText("notifications.missedDoseTitle", language),
    body: missedNotificationBody(dose.medicationName, dose.dosage, event.localDate, event.localTime, language),
    tag,
    data: { type: "missed-dose", doseId: eventId, userId: event.userId, medicationId: event.medicationId, url: "/" }
  };
}

export function revalidationSql(eventType: NotificationEventType, lock = false): string {
  const requiredState = eventType === "REMINDER" ? "PENDING" : "MISSED";
  // For REMINDER events, also gate on snooze_until so that a snoozed but still-PENDING
  // dose is not re-delivered before the snooze time expires.
  const snoozeGuard = eventType === "REMINDER"
    ? "\n      AND (o.snooze_until IS NULL OR o.snooze_until<=UTC_TIMESTAMP(3))\n      AND DATE_ADD(GREATEST(o.scheduled_at_utc,COALESCE(o.snooze_until,o.scheduled_at_utc)),INTERVAL 60 MINUTE)>UTC_TIMESTAMP(3)"
    : "";
  return `SELECT o.id
    FROM dose_occurrences o
    JOIN medications m ON m.id=o.medication_id
    JOIN medication_times mt ON mt.medication_id=m.id AND TIME_FORMAT(mt.time_of_day,'%H:%i')=TIME_FORMAT(o.local_time,'%H:%i')
    WHERE o.id=? AND m.id=? AND m.user_id=? AND m.active=1
      AND m.schedule_version=? AND o.schedule_version=m.schedule_version
      AND o.local_date BETWEEN m.start_date AND m.end_date
      AND NOT EXISTS (SELECT 1 FROM activities a WHERE a.user_id=m.user_id AND a.related_entity_type='MEDICATION' AND a.related_entity_id=m.id AND a.type IN ('MEDICINE_ADDED','MEDICINE_RESCHEDULED') AND a.created_at>o.scheduled_at_utc)
      AND o.state='${requiredState}'${snoozeGuard} LIMIT 1${lock ? " FOR UPDATE" : ""}`;
}

export async function occurrenceIsCurrent(db: QueryDb, event: DeliveryOccurrence, lock = false): Promise<boolean> {
  const [rows] = await db.query(revalidationSql(event.eventType, lock), [
    event.occurrenceId,
    event.medicationId,
    event.userId,
    event.scheduleVersion
  ]);
  return rows.length === 1;
}

function token(): string {
  return crypto.randomUUID();
}

function claimWhere(claim: DeliveryClaim): [string, unknown[]] {
  return ["event_id=? AND subscription_id=? AND outcome='CLAIMED' AND claim_token=? AND claim_version=?", [claim.eventId, claim.subscriptionId, claim.token, claim.version]];
}

/** Creates or reclaims an unstarted lease. Expired started leases are recovered as bounded retries by the Worker. */
export async function claimDeliveryAttempt(
  db: QueryDb,
  event: DeliveryOccurrence,
  subscriptionId: number,
  scheduledAt: unknown
): Promise<DeliveryClaim | null> {
  const eventId = notificationEventId(event);
  const claimToken = token();
  const [insert] = await db.query(
    `INSERT IGNORE INTO push_delivery_attempts
      (event_id,occurrence_id,medication_id,schedule_version,user_id,subscription_id,event_type,scheduled_at,attempted_at,outcome,retry_count,claim_token,claim_version,lease_expires_at)
     VALUES (?,?,?,?,?,?,?,?,NOW(3),'CLAIMED',0,?,1,DATE_ADD(NOW(3),INTERVAL ? SECOND))`,
    [eventId, event.occurrenceId, event.medicationId, event.scheduleVersion, event.userId, subscriptionId, event.eventType, scheduledAt, claimToken, DELIVERY_LEASE_SECONDS]
  );
  if (Number(insert.affectedRows) === 1) return { eventId, subscriptionId, token: claimToken, version: 1 };

  const [reclaim] = await db.query(
    `UPDATE push_delivery_attempts
     SET outcome='CLAIMED',attempted_at=NOW(3),next_attempt_at=NULL,claim_token=?,claim_version=claim_version+1,
         lease_expires_at=DATE_ADD(NOW(3),INTERVAL ? SECOND),dispatch_started_at=NULL,error_category=NULL
     WHERE event_id=? AND subscription_id=? AND retry_count<? AND
       ((outcome='RETRY' AND next_attempt_at<=NOW(3)) OR
        (outcome='CLAIMED' AND dispatch_started_at IS NULL AND lease_expires_at<=NOW(3)))`,
    [claimToken, DELIVERY_LEASE_SECONDS, eventId, subscriptionId, DELIVERY_MAX_RETRIES]
  );
  if (Number(reclaim.affectedRows) !== 1) return null;
  const [rows] = await db.query(
    "SELECT claim_version FROM push_delivery_attempts WHERE event_id=? AND subscription_id=? AND outcome='CLAIMED' AND claim_token=?",
    [eventId, subscriptionId, claimToken]
  );
  return rows.length === 1 ? { eventId, subscriptionId, token: claimToken, version: Number(rows[0].claim_version) } : null;
}

export async function startDeliveryDispatch(db: QueryDb, claim: DeliveryClaim): Promise<boolean> {
  const [where, values] = claimWhere(claim);
  const [result] = await db.query(
    `UPDATE push_delivery_attempts SET dispatch_started_at=NOW(3),lease_expires_at=DATE_ADD(NOW(3),INTERVAL ? SECOND) WHERE ${where} AND lease_expires_at>NOW(3)`,
    [DELIVERY_LEASE_SECONDS, ...values]
  );
  return Number(result.affectedRows) === 1;
}

export async function finalizeDelivery(db: QueryDb, claim: DeliveryClaim, outcome: DeliveryOutcome, providerStatus?: number, errorCategory?: string): Promise<boolean> {
  const [where, values] = claimWhere(claim);
  const retry = outcome === "RETRY";
  const [result] = await db.query(
    `UPDATE push_delivery_attempts SET outcome=?,provider_status=?,error_category=?,next_attempt_at=${retry ? "DATE_ADD(NOW(3),INTERVAL 5 MINUTE)" : "NULL"},lease_expires_at=NULL,uncertain_at=${outcome === "UNCERTAIN" ? "NOW(3)" : "uncertain_at"}${retry ? ",retry_count=retry_count+1" : ""} WHERE ${where}`,
    [outcome, providerStatus ?? null, errorCategory ?? null, ...values]
  );
  return Number(result.affectedRows) === 1;
}

/** Releases only an unstarted lease. Exhausted attempts become FAILED instead of requeueing. */
export async function releaseUnstartedClaim(db: QueryDb, claim: DeliveryClaim, errorCategory: string): Promise<boolean> {
  const [where, values] = claimWhere(claim);
  const [result] = await db.query(
    `UPDATE push_delivery_attempts
     SET outcome=IF(retry_count+1>=?,'FAILED','RETRY'),error_category=?,retry_count=retry_count+1,
         next_attempt_at=IF(retry_count+1>=?,NULL,DATE_ADD(NOW(3),INTERVAL 5 MINUTE)),lease_expires_at=NULL
     WHERE ${where} AND dispatch_started_at IS NULL`,
    [DELIVERY_MAX_RETRIES, errorCategory, DELIVERY_MAX_RETRIES, ...values]
  );
  return Number(result.affectedRows) === 1;
}

export async function obsoleteClaim(db: QueryDb, claim: DeliveryClaim): Promise<boolean> {
  return finalizeDelivery(db, claim, "OBSOLETE");
}
