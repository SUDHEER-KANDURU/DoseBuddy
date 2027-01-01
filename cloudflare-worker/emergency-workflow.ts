import { emergencyPayload, validEmergencyLocation } from "./emergency-sharing.ts";
import { sendWebPush, type PushSubscriptionData } from "./web-push.ts";
import { MailDeliveryError } from "./gmail-smtp.ts";

type Db = { query(sql: string, values?: unknown[]): Promise<[any, unknown]> };
type Push = (subscription: PushSubscriptionData, payload: ReturnType<typeof emergencyPayload>, config: any) => Promise<{ ok: boolean; status?: number; expired?: boolean; retryable?: boolean }>;
type Email = (message: { to: string; subject: string; text: string }) => Promise<void>;
export function missingEmergencyAccuracyColumn(error: unknown): boolean {
  const failure = error as { code?: string; errno?: number; message?: string };
  return (failure?.code === "ER_BAD_FIELD_ERROR" || failure?.errno === 1054) &&
    /accuracy_m/i.test(String(failure.message || ""));
}
async function queryWithOptionalAccuracy(db: Db, sql: string, legacySql: string, values: unknown[] = [], legacyValues = values) {
  try { return await db.query(sql, values); }
  catch (error) {
    if (!missingEmergencyAccuracyColumn(error)) throw error;
    return db.query(legacySql, legacyValues);
  }
}
const EVENT_LIFETIME_HOURS = 4;
export const EMERGENCY_LOCATION_LIFETIME_MS = EVENT_LIFETIME_HOURS * 60 * 60 * 1000;
export function emergencyUtcIso(value: unknown): string | null {
  if (value == null) return null;
  const text = value instanceof Date ? value.toISOString() : String(value).replace(' ', 'T');
  const timestamp = new Date(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?$/.test(text) ? `${text}Z` : text);
  return Number.isNaN(timestamp.getTime()) ? null : timestamp.toISOString();
}
export const emergencyEventId = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
export async function emergencyRequestIdForConversation(patientId: number, conversationId: string) {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${patientId}:${conversationId}`)));
  digest[6] = (digest[6] & 0x0f) | 0x40;
  digest[8] = (digest[8] & 0x3f) | 0x80;
  const hex = [...digest.slice(0, 16)].map(byte => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export async function createEmergencyEvent(db: Db, patientId: number, requestId: string, source: "MANUAL" | "AI", shareLocation: boolean) {
  if (!emergencyEventId(requestId)) throw new Error("Invalid emergency request ID");
  const [settings] = await db.query("SELECT auto_alerts_enabled,share_location,consent_created_at,consent_version FROM emergency_sharing_settings WHERE user_id=? LIMIT 1", [patientId]);
  const [relations] = await db.query("SELECT id FROM caregiver_relationships WHERE patient_id=? AND status='ACTIVE' AND patient_consent_at IS NOT NULL ORDER BY id LIMIT 1", [patientId]);
  const validConsent = Boolean(settings[0]?.consent_created_at) && Number(settings[0]?.consent_version) === 1;
  if (source === "AI" && (!relations.length || !validConsent || Number(settings[0]?.auto_alerts_enabled) !== 1)) return { status: "DISABLED" as const };
  const id = crypto.randomUUID();
  await db.query(`INSERT IGNORE INTO emergency_events
    (id,user_id,conversation_id,relationship_id,trigger_source,status,share_location,sharing_expires_at)
    VALUES (?,?,?,? ,?,'ACTIVE',?,DATE_ADD(UTC_TIMESTAMP(3),INTERVAL 4 HOUR))`,
    [id, patientId, requestId, relations[0]?.id ?? null, source, Number(shareLocation && validConsent && Number(settings[0]?.share_location) === 1)]);
  const [events] = await db.query("SELECT id,status,share_location,sharing_expires_at,created_at FROM emergency_events WHERE user_id=? AND conversation_id=? LIMIT 1", [patientId, requestId]);
  return { status: "ACTIVE" as const, event: events[0] };
}

export async function eligibleEmergencyCaregivers(db: Db, patientId: number) {
  const [rows] = await db.query(`SELECT r.id AS relationshipId,r.caregiver_user_id AS caregiverId,u.name,u.email
    FROM caregiver_relationships r JOIN users u ON u.id=r.caregiver_user_id
    WHERE r.patient_id=? AND r.status='ACTIVE' AND r.patient_consent_at IS NOT NULL
    ORDER BY r.id`, [patientId]);
  return rows as { relationshipId: number; caregiverId: number; name: string; email: string }[];
}

/** Provider acceptance is recorded separately from caregiver acknowledgment.
 * A claim with an unknown provider result is never replayed automatically. */
export async function dispatchEmergencyEvent(db: Db, input: {
  eventId: string; patientId: number; patientName: string; frontendOrigin: string; config?: any; push?: Push; email?: Email;
}) {
  const [events] = await queryWithOptionalAccuracy(db, `SELECT id,status,share_location,latitude,longitude,accuracy_m,
    DATE_FORMAT(location_updated_at,'%Y-%m-%d %H:%i:%s.%f') AS location_updated_at,
    DATE_FORMAT(sharing_expires_at,'%Y-%m-%d %H:%i:%s.%f') AS sharing_expires_at,
    DATE_FORMAT(created_at,'%Y-%m-%d %H:%i:%s.%f') AS created_at
    FROM emergency_events WHERE id=? AND user_id=? LIMIT 1`, `SELECT id,status,share_location,latitude,longitude,NULL AS accuracy_m,
    DATE_FORMAT(location_updated_at,'%Y-%m-%d %H:%i:%s.%f') AS location_updated_at,
    DATE_FORMAT(sharing_expires_at,'%Y-%m-%d %H:%i:%s.%f') AS sharing_expires_at,
    DATE_FORMAT(created_at,'%Y-%m-%d %H:%i:%s.%f') AS created_at
    FROM emergency_events WHERE id=? AND user_id=? LIMIT 1`, [input.eventId, input.patientId]);
  const event = events[0];
  if (!event || event.status !== "ACTIVE") return { status: "INACTIVE", caregivers: 0, pushAccepted: 0, emailAccepted: 0 };
  const caregivers = await eligibleEmergencyCaregivers(db, input.patientId);
  let pushAccepted = 0, emailAccepted = 0, pushFailed = 0, emailFailed = 0, pushUncertain = 0, emailUncertain = 0;
  const safeName = String(input.patientName || "A linked person").slice(0, 80);
  const timestamp = emergencyUtcIso(event.created_at) ?? new Date().toISOString();
  const locationTimestamp = emergencyUtcIso(event.location_updated_at);
  const expiresAt = emergencyUtcIso(event.sharing_expires_at);
  const location = Number(event.share_location) === 1 && event.latitude != null && event.longitude != null &&
    expiresAt && Date.parse(expiresAt) > Date.now()
    ? validEmergencyLocation({ latitude: Number(event.latitude), longitude: Number(event.longitude),
        ...(event.accuracy_m == null ? {} : { accuracyMeters: Number(event.accuracy_m) }) }) : undefined;
  for (const caregiver of caregivers) {
    try {
    const [subscriptions] = await db.query("SELECT id,subscription_data FROM push_subscriptions WHERE user_id=? AND active=1", [caregiver.caregiverId]);
    for (const subscription of subscriptions) {
      const [claim] = await db.query(`INSERT IGNORE INTO emergency_delivery_attempts
        (event_id,subscription_id,outcome,attempt_count,lease_expires_at)
        VALUES (?,?,'CLAIMED',1,DATE_ADD(UTC_TIMESTAMP(3),INTERVAL 2 MINUTE))`, [event.id, subscription.id]);
      if (!claim.affectedRows) {
        const [retry] = await db.query(`UPDATE emergency_delivery_attempts SET outcome='CLAIMED',attempt_count=attempt_count+1,
          next_attempt_at=NULL,dispatch_started_at=NULL WHERE event_id=? AND subscription_id=?
          AND outcome='RETRY' AND next_attempt_at<=UTC_TIMESTAMP(3) AND attempt_count<3`, [event.id, subscription.id]);
        if (!retry.affectedRows) continue;
      }
      let started = false;
      try {
        const data = JSON.parse(subscription.subscription_data) as PushSubscriptionData;
        const config = typeof input.config === "function" ? input.config() : input.config;
        const [active] = await db.query("SELECT id FROM caregiver_relationships WHERE id=? AND patient_id=? AND caregiver_user_id=? AND status='ACTIVE' AND patient_consent_at IS NOT NULL LIMIT 1", [caregiver.relationshipId, input.patientId, caregiver.caregiverId]);
        if (!active.length) { await db.query("UPDATE emergency_delivery_attempts SET outcome='FAILED' WHERE event_id=? AND subscription_id=?", [event.id, subscription.id]); continue; }
        await db.query("UPDATE emergency_delivery_attempts SET dispatch_started_at=UTC_TIMESTAMP(3) WHERE event_id=? AND subscription_id=?", [event.id, subscription.id]);
        started = true;
        const result = await (input.push || sendWebPush)(data, emergencyPayload(event.id, safeName, timestamp, location), config);
        if (result.expired) await db.query("UPDATE push_subscriptions SET active=0 WHERE id=?", [subscription.id]);
        const retryable = !result.ok && !result.expired && result.retryable && Boolean(result.status && (result.status === 429 || result.status >= 500));
        const uncertain = !result.ok && !result.expired && !result.status;
        await db.query(`UPDATE emergency_delivery_attempts SET outcome=?,provider_status=?,
          next_attempt_at=IF(?=1,DATE_ADD(UTC_TIMESTAMP(3),INTERVAL 1 MINUTE),NULL)
          WHERE event_id=? AND subscription_id=?`, [result.ok ? "ACCEPTED" : result.expired ? "EXPIRED" : retryable ? "RETRY" : uncertain ? "UNCERTAIN" : "FAILED", result.status ?? null, Number(retryable), event.id, subscription.id]);
        if (result.ok) pushAccepted++; else if (uncertain) pushUncertain++; else pushFailed++;
      } catch {
        await db.query("UPDATE emergency_delivery_attempts SET outcome=? WHERE event_id=? AND subscription_id=?", [started ? "UNCERTAIN" : "FAILED", event.id, subscription.id]);
        if (started) pushUncertain++; else pushFailed++;
      }
    }
    if (!input.email) continue;
    const [claim] = await db.query(`INSERT IGNORE INTO emergency_email_attempts (event_id,caregiver_user_id,outcome)
      VALUES (?,?,'CLAIMED')`, [event.id, caregiver.caregiverId]);
    if (!claim.affectedRows) {
      const [retry] = await db.query(`UPDATE emergency_email_attempts SET outcome='CLAIMED',attempt_count=attempt_count+1,
        next_attempt_at=NULL,dispatch_started_at=NULL WHERE event_id=? AND caregiver_user_id=?
        AND outcome='RETRY' AND next_attempt_at<=UTC_TIMESTAMP(3) AND attempt_count<3`, [event.id, caregiver.caregiverId]);
      if (!retry.affectedRows) continue;
    }
    let started = false;
    try {
      const [active] = await db.query("SELECT id FROM caregiver_relationships WHERE id=? AND patient_id=? AND caregiver_user_id=? AND status='ACTIVE' AND patient_consent_at IS NOT NULL LIMIT 1", [caregiver.relationshipId, input.patientId, caregiver.caregiverId]);
      if (!active.length) { await db.query("UPDATE emergency_email_attempts SET outcome='FAILED' WHERE event_id=? AND caregiver_user_id=?", [event.id, caregiver.caregiverId]); continue; }
      await db.query("UPDATE emergency_email_attempts SET dispatch_started_at=UTC_TIMESTAMP(3) WHERE event_id=? AND caregiver_user_id=?", [event.id, caregiver.caregiverId]);
      started = true;
      await input.email({ to: caregiver.email, subject: "URGENT — Possible Medical Emergency",
        text: `${safeName} may need urgent assistance. Event time: ${timestamp}. ${location ? `Location recorded ${locationTimestamp || timestamp}${location.accuracyMeters == null ? "" : ` with accuracy ±${Math.round(location.accuracyMeters)} m`}. ` : ""}Open DoseBuddy for the latest authorized location: ${input.frontendOrigin}/?emergency=${event.id}\nPlease contact the patient and local emergency services directly if needed. This message does not confirm an ambulance or emergency service was contacted.` });
      await db.query("UPDATE emergency_email_attempts SET outcome='ACCEPTED' WHERE event_id=? AND caregiver_user_id=?", [event.id, caregiver.caregiverId]);
      emailAccepted++;
    } catch (error) {
      const knownRejection = error instanceof MailDeliveryError && error.category === "temporary";
      const knownFailure = error instanceof MailDeliveryError && ["configuration", "unsupported-address", "authentication", "sender", "recipient", "permanent"].includes(error.category);
      await db.query(`UPDATE emergency_email_attempts SET outcome=?,next_attempt_at=IF(?=1,DATE_ADD(UTC_TIMESTAMP(3),INTERVAL 2 MINUTE),NULL)
        WHERE event_id=? AND caregiver_user_id=?`, [knownRejection ? "RETRY" : knownFailure || !started ? "FAILED" : "UNCERTAIN", Number(knownRejection), event.id, caregiver.caregiverId]);
      if (knownRejection || knownFailure || !started) emailFailed++; else emailUncertain++;
    }
    } catch {
      // A database or subscription failure for one approved caregiver cannot
      // prevent attempts for the remaining approved caregivers.
      pushFailed++; emailFailed++;
    }
  }
  return { status: caregivers.length ? "ALERT_ATTEMPTED" : "NO_CAREGIVER", caregivers: caregivers.length,
    pushAccepted, emailAccepted, pushFailed, emailFailed, pushUncertain, emailUncertain, eventId: event.id };
}

export async function emergencyEventForActor(db: Db, eventId: string, actorId: number) {
  const [rows] = await queryWithOptionalAccuracy(db, `SELECT e.id,e.user_id AS patientId,e.trigger_source AS source,e.status,
    DATE_FORMAT(e.created_at,'%Y-%m-%d %H:%i:%s.%f') AS createdAt,
    e.share_location AS shareLocation,e.latitude,e.longitude,e.accuracy_m AS accuracyMeters,e.location_note AS locationNote,
    DATE_FORMAT(e.location_updated_at,'%Y-%m-%d %H:%i:%s.%f') AS locationUpdatedAt,
    DATE_FORMAT(e.sharing_expires_at,'%Y-%m-%d %H:%i:%s.%f') AS sharingExpiresAt,
    u.name AS patientName,u.phone AS patientPhone,
    (SELECT COUNT(*) FROM emergency_caregiver_responses a WHERE a.event_id=e.id AND a.status IN ('ACKNOWLEDGED','RESPONDING')) AS acknowledgedCount
    FROM emergency_events e JOIN users u ON u.id=e.user_id WHERE e.id=? LIMIT 1`, `SELECT e.id,e.user_id AS patientId,e.trigger_source AS source,e.status,
    DATE_FORMAT(e.created_at,'%Y-%m-%d %H:%i:%s.%f') AS createdAt,
    e.share_location AS shareLocation,e.latitude,e.longitude,NULL AS accuracyMeters,e.location_note AS locationNote,
    DATE_FORMAT(e.location_updated_at,'%Y-%m-%d %H:%i:%s.%f') AS locationUpdatedAt,
    DATE_FORMAT(e.sharing_expires_at,'%Y-%m-%d %H:%i:%s.%f') AS sharingExpiresAt,
    u.name AS patientName,u.phone AS patientPhone,
    (SELECT COUNT(*) FROM emergency_caregiver_responses a WHERE a.event_id=e.id AND a.status IN ('ACKNOWLEDGED','RESPONDING')) AS acknowledgedCount
    FROM emergency_events e JOIN users u ON u.id=e.user_id WHERE e.id=? LIMIT 1`, [eventId]);
  const event = rows[0];
  if (!event) return null;
  const isPatient = Number(event.patientId) === actorId;
  if (!isPatient) {
    const [authorized] = await db.query("SELECT id FROM caregiver_relationships WHERE patient_id=? AND caregiver_user_id=? AND status='ACTIVE' AND patient_consent_at IS NOT NULL LIMIT 1", [event.patientId, actorId]);
    if (!authorized.length) return null;
  }
  const [delivery] = await db.query(`SELECT r.caregiver_user_id AS caregiverId,u.name AS caregiverName,
    (SELECT m.outcome FROM emergency_email_attempts m WHERE m.event_id=? AND m.caregiver_user_id=r.caregiver_user_id LIMIT 1) AS emailOutcome,
    (SELECT COUNT(*) FROM emergency_delivery_attempts a JOIN push_subscriptions s ON s.id=a.subscription_id
      WHERE a.event_id=? AND s.user_id=r.caregiver_user_id AND a.outcome='ACCEPTED') AS pushAccepted,
    (SELECT x.status FROM emergency_caregiver_responses x WHERE x.event_id=? AND x.caregiver_user_id=r.caregiver_user_id LIMIT 1) AS responseStatus
    FROM caregiver_relationships r JOIN users u ON u.id=r.caregiver_user_id
    WHERE r.patient_id=? AND r.status='ACTIVE' AND r.patient_consent_at IS NOT NULL AND (?=1 OR r.caregiver_user_id=?) ORDER BY r.id`,
    [eventId, eventId, eventId, event.patientId, Number(isPatient), actorId]);
  event.delivery = delivery;
  const expiry = emergencyUtcIso(event.sharingExpiresAt);
  const locationCurrent = Number(event.shareLocation) === 1 && event.status === "ACTIVE" &&
    expiry && new Date(expiry).getTime() > Date.now();
  if (!locationCurrent) { event.latitude = null; event.longitude = null; event.accuracyMeters = null; event.locationNote = null; }
  event.locationSharingActive = Boolean(locationCurrent);
  event.createdAt = emergencyUtcIso(event.createdAt);
  event.locationUpdatedAt = emergencyUtcIso(event.locationUpdatedAt);
  event.sharingExpiresAt = expiry;
  if (!isPatient) {
    const [profile] = await db.query("SELECT allergies,medications,conditions,blood_group AS bloodGroup,notes FROM emergency_medical_profiles WHERE user_id=? AND share_with_caregivers=1 LIMIT 1", [event.patientId]);
    event.medicalProfile = profile[0] ?? null;
  }
  return event;
}

export async function updateEmergencyLocation(db: Db, eventId: string, patientId: number, location: unknown, note?: unknown) {
  const point = validEmergencyLocation(location);
  const manualNote = typeof note === "string" ? note.trim().slice(0, 160) : "";
  if (!point && !manualNote) return false;
  const [result] = await queryWithOptionalAccuracy(db, `UPDATE emergency_events SET latitude=COALESCE(?,latitude),longitude=COALESCE(?,longitude),accuracy_m=IF(? IS NULL,accuracy_m,?),location_note=COALESCE(?,location_note),location_updated_at=IF(? IS NULL,location_updated_at,UTC_TIMESTAMP(3))
    WHERE id=? AND user_id=? AND status='ACTIVE' AND share_location=1 AND sharing_expires_at>UTC_TIMESTAMP(3)`,
    `UPDATE emergency_events SET latitude=COALESCE(?,latitude),longitude=COALESCE(?,longitude),location_note=COALESCE(?,location_note),location_updated_at=IF(? IS NULL,location_updated_at,UTC_TIMESTAMP(3))
    WHERE id=? AND user_id=? AND status='ACTIVE' AND share_location=1 AND sharing_expires_at>UTC_TIMESTAMP(3)`,
    [point?.latitude ?? null, point?.longitude ?? null, point?.latitude ?? null, point?.accuracyMeters ?? null, manualNote || null, point?.latitude ?? null, eventId, patientId],
    [point?.latitude ?? null, point?.longitude ?? null, manualNote || null, point?.latitude ?? null, eventId, patientId]);
  return result.affectedRows > 0;
}

export async function stopEmergencySharing(db: Db, eventId: string, patientId: number) {
  const [result] = await queryWithOptionalAccuracy(db,
    "UPDATE emergency_events SET share_location=0,latitude=NULL,longitude=NULL,accuracy_m=NULL,location_note=NULL,location_updated_at=NULL WHERE id=? AND user_id=? AND status='ACTIVE'",
    "UPDATE emergency_events SET share_location=0,latitude=NULL,longitude=NULL,location_note=NULL,location_updated_at=NULL WHERE id=? AND user_id=? AND status='ACTIVE'", [eventId, patientId]);
  return result.affectedRows > 0;
}

export async function resolveEmergencyEvent(db: Db, eventId: string, patientId: number) {
  const [result] = await queryWithOptionalAccuracy(db,
    "UPDATE emergency_events SET status='RESOLVED',resolved_at=UTC_TIMESTAMP(3),share_location=0,latitude=NULL,longitude=NULL,accuracy_m=NULL,location_note=NULL,location_updated_at=NULL WHERE id=? AND user_id=? AND status='ACTIVE'",
    "UPDATE emergency_events SET status='RESOLVED',resolved_at=UTC_TIMESTAMP(3),share_location=0,latitude=NULL,longitude=NULL,location_note=NULL,location_updated_at=NULL WHERE id=? AND user_id=? AND status='ACTIVE'", [eventId, patientId]);
  return result.affectedRows > 0;
}

export async function respondToEmergency(db: Db, eventId: string, caregiverId: number, status: "ACKNOWLEDGED" | "RESPONDING") {
  const [event] = await db.query("SELECT e.id FROM emergency_events e JOIN caregiver_relationships r ON r.patient_id=e.user_id AND r.caregiver_user_id=? AND r.status='ACTIVE' AND r.patient_consent_at IS NOT NULL WHERE e.id=? AND e.status='ACTIVE' LIMIT 1", [caregiverId, eventId]);
  if (!event.length) return false;
  await db.query("INSERT INTO emergency_caregiver_responses (event_id,caregiver_user_id,status) VALUES (?,?,?) ON DUPLICATE KEY UPDATE updated_at=IF(status=VALUES(status) OR status='RESPONDING',updated_at,UTC_TIMESTAMP(3)),status=IF(status='RESPONDING',status,VALUES(status))", [eventId, caregiverId, status]);
  return true;
}

export async function expireEmergencyLocations(db: Db) {
  await queryWithOptionalAccuracy(db,
    "UPDATE emergency_events SET share_location=0,latitude=NULL,longitude=NULL,accuracy_m=NULL,location_note=NULL,location_updated_at=NULL,status='EXPIRED' WHERE status='ACTIVE' AND sharing_expires_at<=UTC_TIMESTAMP(3)",
    "UPDATE emergency_events SET share_location=0,latitude=NULL,longitude=NULL,location_note=NULL,location_updated_at=NULL,status='EXPIRED' WHERE status='ACTIVE' AND sharing_expires_at<=UTC_TIMESTAMP(3)");
}
