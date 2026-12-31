import { sendWebPush, type PushSubscriptionData } from "./web-push.ts";

type Db = { query(sql: string, values?: unknown[]): Promise<[any, unknown]>; beginTransaction(): Promise<void>; commit(): Promise<void>; rollback(): Promise<void> };
type PushResult = { ok: boolean; status?: number; expired?: boolean; retryable?: boolean };
export type EmergencyPush = (subscription: PushSubscriptionData, payload: ReturnType<typeof emergencyPayload>, config: any) => Promise<PushResult>;
export const EMERGENCY_CONSENT_VERSION = 1;

export function emergencyPayload(eventId: string, displayName: string, timestamp: string, location?: { latitude: number; longitude: number; accuracyMeters?: number }) {
  const safeName = displayName.trim().slice(0, 80) || "A linked person";
  return {
    title: "DoseBuddy · Possible emergency",
    body: `${safeName} may need urgent help (${timestamp}). ${location ? `Location available in DoseBuddy${location.accuracyMeters == null ? "" : ` (accuracy ±${Math.round(location.accuracyMeters)} m)`}. ` : ""}Open DoseBuddy for the latest location, or contact them directly.`,
    tag: `caregiver-emergency-${eventId}`,
    data: { url: `/?emergency=${encodeURIComponent(eventId)}`, eventType: "caregiver-possible-emergency", eventId }
  };
}

export function validEmergencyLocation(value: unknown): { latitude: number; longitude: number; accuracyMeters?: number } | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { latitude, longitude, accuracyMeters } = value as Record<string, unknown>;
  if (typeof latitude !== "number" || typeof longitude !== "number" || !Number.isFinite(latitude) || !Number.isFinite(longitude) || Math.abs(latitude) > 90 || Math.abs(longitude) > 180) return undefined;
  if (accuracyMeters !== undefined && (typeof accuracyMeters !== "number" || !Number.isFinite(accuracyMeters) || accuracyMeters < 0 || accuracyMeters > 100000)) return undefined;
  return accuracyMeters === undefined ? { latitude, longitude } : { latitude, longitude, accuracyMeters: Math.round(accuracyMeters * 100) / 100 };
}

export async function emergencySettings(db: Db, userId: number) {
  const [rows] = await db.query(`SELECT
    IF(EXISTS(SELECT 1 FROM caregiver_relationships r WHERE r.patient_id=s.user_id AND r.status='ACTIVE' AND r.patient_consent_at IS NOT NULL),s.auto_alerts_enabled,0) AS enabled,
    IF(EXISTS(SELECT 1 FROM caregiver_relationships r WHERE r.patient_id=s.user_id AND r.status='ACTIVE' AND r.patient_consent_at IS NOT NULL),s.share_location,0) AS shareLocation,
    s.consent_created_at AS consentCreatedAt,s.consent_updated_at AS consentUpdatedAt,s.consent_version AS consentVersion
    FROM emergency_sharing_settings s WHERE s.user_id=?`, [userId]);
  return rows[0] || { enabled: 0, shareLocation: 0, relationshipId: null, consentCreatedAt: null, consentUpdatedAt: null, consentVersion: EMERGENCY_CONSENT_VERSION };
}

export async function saveEmergencySettings(db: Db, userId: number, enabled: boolean, shareLocation: boolean, relationshipId: number | null) {
  if (enabled || shareLocation) {
    const [relations] = await db.query("SELECT id FROM caregiver_relationships WHERE id=? AND patient_id=? AND status='ACTIVE' AND patient_consent_at IS NOT NULL LIMIT 1", [relationshipId, userId]);
    if (!relations.length) return false;
  }
  await db.query(`INSERT INTO emergency_sharing_settings
    (user_id,caregiver_relationship_id,auto_alerts_enabled,share_location,consent_created_at,consent_updated_at,consent_version)
    VALUES (?,?,?,?,IF(?,NOW(3),NULL),NOW(3),?)
    ON DUPLICATE KEY UPDATE caregiver_relationship_id=VALUES(caregiver_relationship_id),auto_alerts_enabled=VALUES(auto_alerts_enabled),
    share_location=VALUES(share_location),consent_created_at=COALESCE(consent_created_at,IF(VALUES(auto_alerts_enabled)=1 OR VALUES(share_location)=1,NOW(3),NULL)),
    consent_updated_at=NOW(3),consent_version=VALUES(consent_version)`,
    [userId, enabled || shareLocation ? relationshipId : null, enabled ? 1 : 0, shareLocation ? 1 : 0, enabled || shareLocation ? 1 : 0, EMERGENCY_CONSENT_VERSION]);
  return true;
}

/** A unique user/conversation event and per-subscription claim prevent duplicate Web Push.
 * An uncertain dispatch is never retried automatically because the provider may have accepted it. */
export async function dispatchEmergency(db: Db, input: {
  userId: number; conversationId: string; displayName: string; location?: unknown;
  config: any; push?: EmergencyPush; forceRetry?: boolean;
}) {
  const [allowed] = await db.query(`SELECT s.share_location AS shareLocation,r.id AS relationshipId,r.caregiver_user_id AS caregiverId
    FROM emergency_sharing_settings s JOIN caregiver_relationships r ON r.id=s.caregiver_relationship_id
    WHERE s.user_id=? AND s.auto_alerts_enabled=1 AND s.consent_created_at IS NOT NULL
    AND r.patient_id=s.user_id AND r.status='ACTIVE' LIMIT 1`, [input.userId]);
  if (!allowed.length) return { status: "DISABLED", acceptedSubscriptions: 0 };
  const relation = allowed[0];
  const eventId = crypto.randomUUID();
  await db.query(`INSERT IGNORE INTO emergency_events (id,user_id,conversation_id,relationship_id) VALUES (?,?,?,?)`,
    [eventId, input.userId, input.conversationId, relation.relationshipId]);
  const [events] = await db.query("SELECT id,relationship_id,created_at FROM emergency_events WHERE user_id=? AND conversation_id=? LIMIT 1", [input.userId, input.conversationId]);
  const event = events[0];
  if (!event || Number(event.relationship_id) !== Number(relation.relationshipId)) return { status: "ALREADY_RECORDED", acceptedSubscriptions: 0, eventId: event?.id };
  const [subs] = await db.query("SELECT id,subscription_data FROM push_subscriptions WHERE user_id=? AND active=1", [relation.caregiverId]);
  if (!subs.length) return { status: "NO_SUBSCRIPTION", acceptedSubscriptions: 0, eventId: event.id };
  const location = Number(relation.shareLocation) === 1 ? validEmergencyLocation(input.location) : undefined;
  const timestamp = new Date(event.created_at).toISOString();
  let accepted = 0, failed = 0, uncertain = 0, duplicate = 0;
  for (const sub of subs) {
    const [claim] = await db.query(`INSERT IGNORE INTO emergency_delivery_attempts
      (event_id,subscription_id,outcome,attempt_count,lease_expires_at) VALUES (?,?,'CLAIMED',1,DATE_ADD(NOW(3),INTERVAL 2 MINUTE))`, [event.id, sub.id]);
    if (!claim.affectedRows) {
      // Only a known provider rejection is safe to retry; expired and unknown
      // outcomes must not produce another alert.
      const [retry] = await db.query(`UPDATE emergency_delivery_attempts SET outcome='CLAIMED',attempt_count=attempt_count+1,
        lease_expires_at=DATE_ADD(NOW(3),INTERVAL 2 MINUTE),dispatch_started_at=NULL
        WHERE event_id=? AND subscription_id=? AND outcome IN ('FAILED','RETRY') AND attempt_count<3
        AND (?=1 OR next_attempt_at IS NULL OR next_attempt_at<=NOW(3))`, [event.id, sub.id, input.forceRetry ? 1 : 0]);
      if (!retry.affectedRows) { duplicate++; continue; }
    }
    let started = false;
    try {
      // Validate deterministic prerequisites before persisting the uncertain
      // provider boundary. A missing key or malformed subscription cannot
      // have reached the push provider.
      const config = typeof input.config === "function" ? input.config() : input.config;
      const subscription = JSON.parse(sub.subscription_data) as PushSubscriptionData;
      await db.beginTransaction();
      const [fresh] = await db.query(`SELECT s.share_location FROM emergency_sharing_settings s JOIN caregiver_relationships r ON r.id=s.caregiver_relationship_id
        WHERE s.user_id=? AND s.auto_alerts_enabled=1 AND s.consent_created_at IS NOT NULL AND r.id=?
        AND r.patient_id=? AND r.status='ACTIVE' FOR UPDATE`, [input.userId, relation.relationshipId, input.userId]);
      if (!fresh.length) {
        await db.query("UPDATE emergency_delivery_attempts SET outcome='FAILED',next_attempt_at=NULL WHERE event_id=? AND subscription_id=?", [event.id, sub.id]);
        await db.commit(); failed++; continue;
      }
      await db.query("UPDATE emergency_delivery_attempts SET dispatch_started_at=NOW(3) WHERE event_id=? AND subscription_id=?", [event.id, sub.id]);
      await db.commit(); started = true;
      const payload = emergencyPayload(event.id, input.displayName, timestamp, Number(fresh[0].share_location) === 1 ? location : undefined);
      const result = await (input.push || sendWebPush)(subscription, payload, config);
      if (result.expired) await db.query("UPDATE push_subscriptions SET active=0 WHERE id=?", [sub.id]);
      await db.query(`UPDATE emergency_delivery_attempts SET outcome=?,provider_status=?,next_attempt_at=IF(?=1,DATE_ADD(NOW(3),INTERVAL 1 MINUTE),NULL)
        WHERE event_id=? AND subscription_id=?`, [result.ok ? "ACCEPTED" : result.expired ? "EXPIRED" : result.retryable ? "RETRY" : "FAILED", result.status ?? null, result.retryable && !result.ok ? 1 : 0, event.id, sub.id]);
      if (result.ok) accepted++; else failed++;
    } catch {
      try { await db.rollback(); } catch {}
      await db.query("UPDATE emergency_delivery_attempts SET outcome=?,next_attempt_at=NULL WHERE event_id=? AND subscription_id=?", [started ? "UNCERTAIN" : "FAILED", event.id, sub.id]);
      if (started) uncertain++; else failed++;
    }
  }
  if (!accepted && !failed && !uncertain && duplicate) {
    const [previous] = await db.query("SELECT outcome FROM emergency_delivery_attempts WHERE event_id=?", [event.id]);
    const acceptedBefore = previous.filter((row: any) => row.outcome === "ACCEPTED").length;
    if (acceptedBefore) return { status: "PROVIDER_ACCEPTED", acceptedSubscriptions: acceptedBefore, eventId: event.id, failed: 0, uncertain: 0, duplicate };
    if (previous.some((row: any) => row.outcome === "UNCERTAIN")) return { status: "UNCERTAIN", acceptedSubscriptions: 0, eventId: event.id, failed: 0, uncertain: previous.length, duplicate };
    if (previous.some((row: any) => row.outcome === "FAILED" || row.outcome === "RETRY")) return { status: "FAILED", acceptedSubscriptions: 0, eventId: event.id, failed: previous.length, uncertain: 0, duplicate };
  }
  return { status: accepted ? "PROVIDER_ACCEPTED" : uncertain ? "UNCERTAIN" : failed ? "FAILED" : "ALREADY_RECORDED", acceptedSubscriptions: accepted, eventId: event.id, failed, uncertain, duplicate };
}
