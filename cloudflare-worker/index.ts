import { createTidbDb } from "./tidb-db.ts";
import bcrypt from "bcryptjs";
import { DOSE_GRACE_MS, addLocalDays, canonicalTimeZone, doseDeadlineReached, effectiveDoseDeadline, occurrencesThroughInstant, resolveLocalOccurrence, zonedParts } from "./scheduling.ts";
import { markOccurrenceMissed, markOccurrenceSkipped, markOccurrenceTaken, preserveLegacySkippedOccurrence, preserveLegacyTakenOccurrence, transact, upsertOccurrence } from "./dose-occurrences.ts";
import { buildDoseNotificationPayload, claimDeliveryAttempt, finalizeDelivery, missedTtlSeconds, notificationEventId, obsoleteClaim, occurrenceIsCurrent, releaseUnstartedClaim, reminderTtlSeconds, startDeliveryDispatch, type DeliveryClaim, type DeliveryOccurrence } from "./notification-delivery.ts";
import { createMissedNotification, historicalMissedDose, summarizeMissedPush } from "./missed-notifications.ts";
import { sendWebPush, type PushSubscriptionData } from "./web-push.ts";
import { buildCaregiverMissedDosePayload, buildPatientApprovedUpdatePayload, caregiverHasPermission, resolveGooglePlace, searchGoogleHospitals, searchGooglePlaceSuggestions, searchOpenStreetMapHospitals, searchOpenStreetMapPlaces, validateCaregiverPermissions, validateHospitalSearch, validatePlaceSuggestionQuery } from "./caregiver-support.ts";
import { mysqlUtcDateTime, parseQuickSymptomInput } from "./quick-symptoms.ts";
import { detectEmergencyRisk } from "./emergency-risk.ts";
import { emergencyRegionForCountry } from "./emergency-region.ts";
import { chatThreads, chatMessages, sendChatMessage, markChatRead, validChatId, validChatRequestId } from "./relationship-chat.ts";
import { emergencySettings, saveEmergencySettings, validEmergencyLocation, EMERGENCY_CONSENT_VERSION } from "./emergency-sharing.ts";
import { createEmergencyEvent, dispatchEmergencyEvent, emergencyEventForActor, emergencyEventId, emergencyRequestIdForConversation, emergencyUtcIso, updateEmergencyLocation, stopEmergencySharing, resolveEmergencyEvent, respondToEmergency, expireEmergencyLocations, missingEmergencyAccuracyColumn } from "./emergency-workflow.ts";
import { calendarDate, changeStock, deductTakenStock, dueRefillReminders, insertTracking, parseTrackingInput, STOCK_UNITS } from "./medicine-stock.ts";
import { WATER_REMINDER_DELIVERY_WINDOW_MS, waterReminderExpiresAt } from "./water-tracker.ts";
import { prescriptionCourse } from "./prescription-course.ts";
import { calculateStreak, type DayCounts } from "./streaks.ts";
import { archiveMedicationDoses, archiveUserMedicationDoses } from "./streak-history.ts";
import { consumeOtp, createRegistrationTicket, issueOtp, normalizedEmail, recordOtpProbe, validRegistrationTicket, verifyGoogle, type AuthConfig } from "./auth-upgrade.ts";
import { emailProviderReady, selectedEmailProvider, sendEmail } from "./email-provider.ts";
import { MailDeliveryError } from "./gmail-smtp.ts";
import { DEFAULT_WATER_GOAL_ML, WATER_DEFAULT_CADENCE_MINUTES, WATER_NEW_SEND_GRACE_MS, waterAmount, waterGoal, waterLocalDate, waterNextReminderAt, waterReminderSlot, validWaterTime } from "./water-tracker.ts";
import languages from "../shared/languages.json" with { type: "json" };
import { serverText } from "./server-localization.ts";

const LANGUAGE_CODES = new Set(languages.map(language => language.code));
function accountLanguage(value: unknown): string {
  return typeof value === "string" && LANGUAGE_CODES.has(value) ? value : "en";
}

export interface Env extends AuthConfig {
  DATABASE_URL: string;
  JWT_SECRET: string;
  /** Comma-separated exact frontend origins. Never include a wildcard. */
  ALLOWED_CORS_ORIGINS?: string;
  GROQ_API_KEY?: string;
  GEMINI_API_KEY?: string;
  GROQ_MODEL?: string;
  GEMINI_MODEL?: string;
  VAPID_PUBLIC_KEY?: string;
  VAPID_PRIVATE_KEY?: string;
  VAPID_EMAIL?: string;
  REMINDER_DISPATCH_QUEUE?: Queue<ReminderDispatchJob>;
  GOOGLE_PLACES_API_KEY?: string;
  WATER_STARTING_GOAL_ML?: string;
  /** Test-only database adapter; Cloudflare bindings never provide this property. */
  TEST_DB_FACTORY?: () => Promise<any>;
  /** Test-only push transport for isolated scheduled-job checks. */
  TEST_PUSH_SENDER?: typeof sendWebPush;
  TEST_EMERGENCY_EMAIL_SENDER?: (message: { to: string; subject: string; text: string }) => Promise<void>;
}

interface ScheduledEvent {
  scheduledTime: number;
  cron: string;
}

type ReminderDispatchJob =
  | { kind: "dose"; occurrenceId: number; subscriptionId: number; claim: DeliveryClaim }
  | { kind: "water"; userId: number; subscriptionId: number; localDate: string; slot: string };

interface ExecutionContext {
  waitUntil(promise: Promise<any>): void;
  passThroughOnException(): void;
}

type Json = Record<string, any>;
type User = Json & { id: number; email: string; password_hash: string; role: string; patient_email?: string | null; time_zone?: string | null; auth_version?: number };

const enc = new TextEncoder(), dec = new TextDecoder(), ACCESS = 900, REFRESH = 30 * 24 * 60 * 60;
// Old database tokens must never authenticate a reused numeric ID in TiDB.
const TOKEN_AUDIENCE = "dosebuddy:tidb:2026-12";
const cors = {
  "access-control-allow-methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
  "access-control-allow-headers": "Authorization, Content-Type",
  "access-control-max-age": "3600"
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...cors, "content-type": "application/json; charset=utf-8" }
  });
const plain = (body: string, status = 200) => new Response(body, { status, headers: cors });
const b64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");

function unb64(value: string) {
  const normal = value.replaceAll("-", "+").replaceAll("_", "/") + "=".repeat((4 - (value.length % 4)) % 4);
  return Uint8Array.from(atob(normal), c => c.charCodeAt(0));
}

function safeIsoDate(value: unknown): string | null {
  if (value == null) return null;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed || trimmed.startsWith("0000-00-00")) return null;
    return trimmed.slice(0, 10);
  }
  if (value instanceof Date) {
    return isNaN(value.getTime()) ? null : value.toISOString().slice(0, 10);
  }
  const d = new Date(value as any);
  return isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10);
}

function safeIsoDateTime(value: unknown): string | null {
  if (value == null) return null;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed || trimmed.startsWith("0000-00-00")) return null;
    const d = new Date(trimmed);
    return isNaN(d.getTime()) ? null : d.toISOString();
  }
  if (value instanceof Date) {
    return isNaN(value.getTime()) ? null : value.toISOString();
  }
  const d = new Date(value as any);
  return isNaN(d.getTime()) ? null : d.toISOString();
}

async function key(secret: string) {
  let raw: Uint8Array;
  try {
    raw = unb64(secret);
  } catch {
    raw = enc.encode(secret);
  }
  return crypto.subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}

async function jwt(env: Env, claims: Json) {
  const h = b64url(enc.encode('{"alg":"HS256","typ":"JWT"}')),
    p = b64url(enc.encode(JSON.stringify({ ...claims, aud: TOKEN_AUDIENCE, iat: Math.floor(Date.now() / 1000) })));
  const s = new Uint8Array(await crypto.subtle.sign("HMAC", await key(env.JWT_SECRET), enc.encode(`${h}.${p}`)));
  return `${h}.${p}.${b64url(s)}`;
}

async function claims(env: Env, token: string) {
  const [h, p, s, extra] = token.split(".");
  if (!h || !p || !s || extra) return null;
  try {
    const valid = await crypto.subtle.verify("HMAC", await key(env.JWT_SECRET), unb64(s), enc.encode(`${h}.${p}`));
    if (!valid) return null;
    const header = JSON.parse(dec.decode(unb64(h))) as Json;
    const payload = JSON.parse(dec.decode(unb64(p))) as Json;
    const now = Math.floor(Date.now() / 1000);
    // Tokens issued before this claim was added keep their original login time.
    const sessionStartedAt = payload.sessionStartedAt ?? payload.iat;
    const lifetime = payload.type === "access" ? ACCESS : payload.type === "refresh" ? REFRESH : 0;
    if (header?.alg !== "HS256" || header?.typ !== "JWT" || payload?.aud !== TOKEN_AUDIENCE ||
        !Number.isSafeInteger(payload.userId) || payload.userId <= 0 ||
        !Number.isSafeInteger(payload.authVersion) || payload.authVersion < 0 ||
        typeof payload.sub !== "string" || normalizedEmail(payload.sub) !== payload.sub ||
        typeof payload.jti !== "string" || !/^[0-9a-f-]{36}$/i.test(payload.jti) ||
        !Number.isInteger(payload.iat) || !Number.isInteger(payload.exp) ||
        !Number.isInteger(sessionStartedAt) || sessionStartedAt > payload.iat ||
        sessionStartedAt > now + 60 || now >= sessionStartedAt + REFRESH ||
        payload.iat > now + 60 || payload.exp <= now || payload.exp <= payload.iat ||
        !lifetime || payload.exp - payload.iat > lifetime + 1 ||
        payload.exp > sessionStartedAt + REFRESH + 1) return null;
    return payload;
  } catch {
    return null;
  }
}

async function getDbConnection(env: Env) {
  if (env.TEST_DB_FACTORY) return env.TEST_DB_FACTORY();
  return createTidbDb(env.DATABASE_URL);
}

async function query<T = Json[]>(
  envOrConn: Env | any,
  statement: string,
  values: unknown[] = []
): Promise<[T, unknown]> {
  const queryStart = Date.now();
  
  if (envOrConn && typeof envOrConn.query === "function") {
    const result = (await envOrConn.query(statement, values)) as [T, unknown];
    const queryTime = Date.now() - queryStart;
    if (queryTime > 1000) {
      console.warn("[DB] Slow query", { operation: /^\s*([A-Z]+)/i.exec(statement)?.[1]?.toUpperCase() ?? "UNKNOWN", durationMs: queryTime });
    }
    return result;
  }
  
  const db = await getDbConnection(envOrConn as Env);
  try {
    const result = (await db.query(statement, values)) as [T, unknown];
    const queryTime = Date.now() - queryStart;
    if (queryTime > 1000) {
      console.warn("[DB] Slow query", { operation: /^\s*([A-Z]+)/i.exec(statement)?.[1]?.toUpperCase() ?? "UNKNOWN", durationMs: queryTime });
    }
    return result;
  } finally {
    try {
      await db.end();
    } catch {
      // Ignore close error on dropped connection
    }
  }
}

async function getUser(envOrConn: Env | any, id: number) {
  const [rows] = await query<User[]>(envOrConn, "SELECT * FROM users WHERE id=? LIMIT 1", [id]);
  return rows[0] ?? null;
}

async function userFor(request: Request, env: Env) {
  const token = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "");
  const c = token ? await claims(env, token) : null;
  if (c?.type !== "access") return null;
  const user = await getUser(env, c.userId);
  return tokenMatchesUser(c, user) ? user : null;
}

function tokenMatchesUser(c: Json, user: User | null): user is User {
  return Boolean(user && c.userId === Number(user.id) &&
    c.sub === normalizedEmail(user.email) &&
    c.authVersion === Number(user.auth_version ?? 0));
}

async function accessible(
  envOrDb: Env | any,
  actor: User,
  target: User,
  permission?: "viewMedicationSchedule" | "viewAdherenceHistory" | "viewSymptoms" | "viewWaterIntake" | "missedDoseAlerts"
): Promise<boolean> {
  if (actor.id === target.id) return true;
  if (!permission || actor.role?.toUpperCase() !== "CAREGIVER" || target.role?.toUpperCase() !== "PATIENT") return false;
  if (envOrDb && typeof envOrDb.query === "function") return caregiverHasPermission(envOrDb, actor.id, target.id, permission);
  let db: any;
  try {
    db = await getDbConnection(envOrDb as Env);
    return await caregiverHasPermission(db, actor.id, target.id, permission);
  } catch { return false; }
  finally { if (db) try { await db.end(); } catch {} }
}

// Archived dose actions survive medicine deletion and time-zone edits. Fetch
// them with a fixed number of queries, prefer the latest occurrence snapshot for
// a slot, and omit a snapshot when the live intake log owns that same slot.
async function archivedAdherenceRows(env: Env, userId: number, from?: string, to?: string, limit?: number, medicine?: string, status?: string): Promise<Json[]> {
  const range = `${from ? " AND h.local_date>=?" : ""}${to ? " AND h.local_date<=?" : ""}`;
  const values = [userId, ...(from ? [from] : []), ...(to ? [to] : [])];
  const historyFilters = (stateColumn: string) =>
    `${medicine ? " AND INSTR(LOWER(h.medication_name), LOWER(?))>0" : ""}${status ? ` AND h.${stateColumn}=?` : ""}`;
  const historyValues = [...values, ...(medicine ? [medicine] : []), ...(status ? [status] : [])];
  const historyLimit = limit === undefined ? "" : ` LIMIT ${Math.max(1, Math.min(limit, 2100))}`;
  const liveSlot = `NOT EXISTS (SELECT 1 FROM intake_logs live
    WHERE live.marker_user_id=h.user_id AND live.medication_id=h.medication_id
      AND live.date=h.local_date AND live.time=h.local_time)`;
  const read = async (table: "streak_dose_history" | "streak_legacy_evidence", sql: string) => {
    try { const [rows] = await query<Json[]>(env, sql, limit === undefined ? values : historyValues); return rows; }
    catch (error) { if (optionalTableMissing(error, table)) return []; throw error; }
  };
  const [legacy, occurrence] = await Promise.all([
    read("streak_legacy_evidence", `SELECT h.id,h.medication_id AS medicationId,h.medication_name AS medicineName,
      NULL AS dosage,DATE_FORMAT(h.local_date,'%Y-%m-%d') AS date,TIME_FORMAT(h.local_time,'%H:%i') AS time,
      h.recorded_state AS status,h.archived_at AS archivedAt,'LEGACY' AS sourceType
      FROM streak_legacy_evidence h LEFT JOIN intake_logs source ON source.id=h.source_log_id
      WHERE h.user_id=? AND source.id IS NULL${range} AND ${liveSlot}${limit === undefined ? "" : historyFilters("recorded_state")}
      ORDER BY ${limit === undefined ? "h.archived_at,h.id" : "h.local_date DESC,h.local_time DESC,h.id DESC"}${historyLimit}`),
    read("streak_dose_history", `SELECT h.id,h.medication_id AS medicationId,h.medication_name AS medicineName,
      h.dosage,DATE_FORMAT(h.local_date,'%Y-%m-%d') AS date,TIME_FORMAT(h.local_time,'%H:%i') AS time,
      h.final_state AS status,h.archived_at AS archivedAt,'OCCURRENCE' AS sourceType
      FROM streak_dose_history h LEFT JOIN dose_occurrences source ON source.id=h.source_occurrence_id
      WHERE h.user_id=? AND source.id IS NULL AND h.final_state<>'PENDING'${range} AND ${liveSlot}${limit === undefined ? "" : historyFilters("final_state")}
      ORDER BY ${limit === undefined ? "h.archived_at,h.id" : "h.local_date DESC,h.local_time DESC,h.id DESC"}${historyLimit}`)
  ]);
  const slots = new Map<string, Json>();
  for (const row of [...legacy, ...occurrence]) {
    if (String(row.status || "").toUpperCase() === "PENDING") continue;
    slots.set(`${row.medicationId}:${row.date}:${row.time}`, row);
  }
  return [...slots.values()];
}

async function requestBody(request: Request): Promise<{ body: Json; error?: string }> {
  try {
    const raw = await request.text();
    if (!raw || !raw.trim()) {
      return { body: {} };
    }
    let text = raw.trim();
    if (text.startsWith("'") && text.endsWith("'") && text.length >= 2) {
      text = text.slice(1, -1).trim();
    }
    const parsed = JSON.parse(text);
    return { body: typeof parsed === "object" && parsed !== null ? parsed : {} };
  } catch (e) {
    return { body: {}, error: "Malformed JSON payload" };
  }
}

function medicationCreatePayload(body: Json): { value?: { name: string; dosage: string; instructions: string | null; startDate: string; endDate: string; times: string[] }; error?: string } {
  const calendarDate = (value: unknown) => {
    if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
    const [year, month, day] = value.split("-").map(Number);
    const date = new Date(Date.UTC(year, month - 1, day));
    return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
  };
  if (typeof body.name !== "string" || !body.name.trim()) return { error: "Medication name is required" };
  if (typeof body.dosage !== "string" || !body.dosage.trim()) return { error: "Medication dosage is required" };
  if (!calendarDate(body.startDate) || !calendarDate(body.endDate)) return { error: "Start and end dates must use YYYY-MM-DD" };
  if (body.endDate < body.startDate) return { error: "End date cannot be before start date" };
  if (!Array.isArray(body.times) || body.times.length === 0) return { error: "At least one medication time is required" };
  const times: string[] = [];
  for (const value of body.times) {
    if (typeof value !== "string") return { error: "Medication times must use HH:mm" };
    const match = /^(\d{2}):(\d{2})(?::00)?$/.exec(value);
    if (!match || Number(match[1]) > 23 || Number(match[2]) > 59) return { error: "Medication times must use HH:mm" };
    times.push(`${match[1]}:${match[2]}`);
  }
  if (new Set(times).size !== times.length) return { error: "Duplicate medication times are not allowed" };
  return {
    value: {
      name: body.name.trim(), dosage: body.dosage.trim(),
      instructions: typeof body.instructions === "string" ? body.instructions : null,
      startDate: body.startDate, endDate: body.endDate, times
    }
  };
}

function medicationSchemaNotReady(error: unknown) {
  const e = error as { code?: unknown; errno?: unknown; message?: unknown; sqlMessage?: unknown };
  const message = [e.message, e.sqlMessage].filter(value => typeof value === "string").join(" ");
  const isBadField = e.code === "ER_BAD_FIELD_ERROR" || e.errno === 1054 || /unknown column/i.test(message);
  return isBadField && /\b(active|schedule_version)\b/i.test(message);
}

function timeZoneSchemaNotReady(error: unknown) {
  const e = error as { code?: unknown; errno?: unknown; message?: unknown; sqlMessage?: unknown };
  const message = [e.message, e.sqlMessage].filter(value => typeof value === "string").join(" ");
  const isBadField = e.code === "ER_BAD_FIELD_ERROR" || e.errno === 1054 || /unknown column/i.test(message);
  return isBadField && /\btime_zone\b/i.test(message);
}

function columnMissing(error: unknown, column: string) {
  const e = error as { code?: unknown; errno?: unknown; message?: unknown; sqlMessage?: unknown };
  const message = [e.message, e.sqlMessage].filter(value => typeof value === "string").join(" ");
  const isBadField = e.code === "ER_BAD_FIELD_ERROR" || e.errno === 1054;
  return isBadField && new RegExp(`\\b${column}\\b`, "i").test(message);
}

// True ONLY when `error` confirms the named optional notification-era table is
// absent (legacy deployments that never ran database-migrations.sql). This
// deliberately matches a single table name so a genuine SQL failure against an
// unrelated table is never mistaken for an optional-schema gap. MySQL raises
// ER_NO_SUCH_TABLE (code 1146) whose message is like:
//   "Table 'dosebuddy.push_delivery_attempts' doesn't exist".
function optionalTableMissing(error: unknown, table: string) {
  const e = error as { code?: unknown; errno?: unknown; message?: unknown; sqlMessage?: unknown };
  const message = [e.message, e.sqlMessage].filter(value => typeof value === "string").join(" ");
  const isNoSuchTable = e.code === "ER_NO_SUCH_TABLE" || e.errno === 1146;
  if (!isNoSuchTable) return false;
  // Require the specific table name to appear, bounded so e.g. "medications"
  // never matches a message about "push_delivery_attempts".
  return new RegExp(`[.'\`]${table}['\`]`, "i").test(message) || new RegExp(`\\b${table}\\b`, "i").test(message);
}

function waterSchemaMissing(error: unknown) {
  return ["water_intake_entries", "water_intake_preferences", "water_reminder_dispatches"]
    .some(table => optionalTableMissing(error, table));
}

function waterStartingGoal(env: Env): number {
  return waterGoal(Number(env.WATER_STARTING_GOAL_ML)) ?? DEFAULT_WATER_GOAL_ML;
}

function waterPreferences(row: Json | undefined, env: Env) {
  return {
    dailyGoalMl: row ? Number(row.daily_goal_ml) : waterStartingGoal(env),
    clinicianLimit: Boolean(row?.clinician_limit),
    remindersEnabled: Boolean(row?.reminders_enabled),
    intervalMinutes: row ? Number(row.interval_minutes) : WATER_DEFAULT_CADENCE_MINUTES,
    wakeStart: String(row?.wake_start ?? "07:00").slice(0, 5),
    wakeEnd: String(row?.wake_end ?? "21:00").slice(0, 5),
    quietStart: String(row?.quiet_start ?? "00:00").slice(0, 5),
    quietEnd: String(row?.quiet_end ?? "00:00").slice(0, 5),
    pausedLocalDate: row?.paused_local_date ? safeIsoDate(row.paused_local_date) : null,
    snoozedUntil: safeIsoDateTime(row?.snoozed_until)
  };
}

async function waterSnapshot(env: Env, userId: number, localDate: string, zone: string) {
  const [[preferences], [entries], [totals]] = await Promise.all([
    query<Json[]>(env, "SELECT * FROM water_intake_preferences WHERE user_id=?", [userId]),
    query<Json[]>(env, `SELECT id,amount_ml AS amountMl,request_id AS requestId,DATE_FORMAT(logged_at,'%Y-%m-%dT%H:%i:%s.%fZ') AS loggedAt,
      DATE_FORMAT(local_date,'%Y-%m-%d') AS localDate,time_zone AS timeZone
      FROM water_intake_entries WHERE user_id=? AND local_date=? ORDER BY logged_at DESC,id DESC LIMIT 30`, [userId, localDate]),
    query<Json[]>(env, "SELECT COALESCE(SUM(amount_ml),0) AS totalMl FROM water_intake_entries WHERE user_id=? AND local_date=?", [userId, localDate])
  ]);
  const totalMl = Number(totals[0]?.totalMl || 0);
  const savedPreferences = waterPreferences(preferences[0], env);
  return { localDate, timeZone: zone, totalMl, entries, preferences: savedPreferences,
    nextReminderAt: waterNextReminderAt(new Date(), zone, savedPreferences, totalMl, savedPreferences.dailyGoalMl),
    suggestedGoalMl: waterStartingGoal(env), goalCustomized: Boolean(preferences[0]) };
}

// True when a notification-era COLUMN the delete/mark paths touch is absent on a
// legacy medications row (e.g. schedule_version). Reuses the same signal as
// medicationSchemaNotReady but is named for the delete/mark call sites.
function medicationColumnMissing(error: unknown) {
  return medicationSchemaNotReady(error);
}

/** Persist one authoritative PENDING -> MISSED transition and its adherence rows.
 * The caller owns the transaction and must dispatch only after that transaction
 * commits. Both the scheduled processor and authenticated batch route use this
 * same conditional transition so they cannot race into separate alert paths.
 */
async function recordMissedOccurrence(db: any, dose: Json): Promise<boolean> {
  const [priorLogs] = await query<Json[]>(db,
    "SELECT status FROM intake_logs WHERE marker_user_id=? AND medication_id=? AND date=? AND TIME_FORMAT(time,'%H:%i')=? FOR UPDATE",
    [dose.user_id, dose.medication_id, dose.local_date, dose.time_str]);
  const priorStates = new Set(priorLogs.map(row => String(row.status || "").toUpperCase()));
  if (priorStates.has("TAKEN")) {
    await preserveLegacyTakenOccurrence(db, Number(dose.occurrence_id));
    return false;
  }
  if (priorStates.has("SKIPPED")) {
    await preserveLegacySkippedOccurrence(db, Number(dose.occurrence_id));
    return false;
  }
  if (priorStates.has("MISSED")) {
    await markOccurrenceMissed(db, Number(dose.occurrence_id));
    return false;
  }
  if (!await markOccurrenceMissed(db, Number(dose.occurrence_id))) return false;
  const log = await upsertIntakeLog(db, {
    occurrenceId: dose.occurrence_id,
    userId: dose.user_id,
    medicationId: dose.medication_id,
    date: dose.local_date,
    time: dose.time_str,
    scheduledAt: dose.scheduled_at_utc,
    status: "MISSED"
  });
  await query(db, "INSERT INTO activities (user_id,type,message,related_entity_type,related_entity_id,created_at) VALUES (?,'DOSE_MISSED',?,'INTAKE_LOG',?,NOW())",
    [dose.user_id, `Missed ${dose.medication_name} (${dose.dosage}) scheduled for ${dose.time_str}`, log.insertId]);
  try {
    await createMissedNotification(db, {
      occurrenceId: Number(dose.occurrence_id), medicationId: Number(dose.medication_id), userId: Number(dose.user_id),
      scheduleVersion: Number(dose.schedule_version), localDate: String(dose.local_date),
      localTime: String(dose.time_str).slice(0, 5), eventType: "MISSED"
    }, String(dose.medication_name), String(dose.dosage));
  } catch (error) {
    if (!optionalTableMissing(error, "missed_notifications")) throw error;
  }
  return true;
}

/** Writes the adherence row on both migrated and pre-notification schemas. */
async function upsertIntakeLog(db: any, row: {
  occurrenceId: number | null;
  userId: number;
  medicationId: number;
  date: string;
  time: string;
  scheduledAt: unknown;
  status: "TAKEN" | "MISSED" | "SKIPPED";
}, knownExistingId?: number | null): Promise<{ insertId: number }> {
  let existingId = Number(knownExistingId || 0);
  if (knownExistingId === undefined) {
    const [existingLogs] = await query<any[]>(db,
      "SELECT id FROM intake_logs WHERE marker_user_id=? AND medication_id=? AND date=? AND TIME_FORMAT(time,'%H:%i')=? ORDER BY id DESC LIMIT 1 FOR UPDATE",
      [row.userId, row.medicationId, row.date, row.time]);
    existingId = Number(existingLogs?.[0]?.id || 0);
  }
  if (existingId) {
    const update = async (includeOccurrenceId: boolean) => {
      const setOccurrence = includeOccurrenceId ? "occurrence_id=?," : "";
      const values = includeOccurrenceId
        ? [row.occurrenceId, row.status, row.status, row.status, row.date, row.time, existingId]
        : [row.status, row.status, row.status, row.date, row.time, existingId];
      // Every completed state is terminal, including an automatically missed dose.
      await query(db,
        `UPDATE intake_logs SET ${setOccurrence}taken_time=IF(?='TAKEN' AND status='PENDING',NOW(),taken_time),
           missed_time=IF(?='MISSED' AND status='PENDING',NOW(),missed_time),
           status=?,scheduled_time=CONCAT(?,' ',?),updated_at=NOW()
         WHERE id=? AND (status IS NULL OR status NOT IN ('TAKEN','MISSED','SKIPPED'))`, values);
    };
    if (row.occurrenceId == null) {
      await update(false);
    } else {
      try { await update(true); }
      catch (error) {
        if (!columnMissing(error, "occurrence_id")) throw error;
        await update(false);
      }
    }
    return { insertId: existingId };
  }

  const execute = async (includeOccurrenceId: boolean) => {
    const columns = includeOccurrenceId
      ? "occurrence_id,marker_user_id,medication_id,date,time,status,scheduled_time,taken_time,missed_time,created_at,updated_at"
      : "marker_user_id,medication_id,date,time,status,scheduled_time,taken_time,missed_time,created_at,updated_at";
    const valuesSql = includeOccurrenceId
      ? "?,?,?,?,?,?,CONCAT(?,' ',?),IF(?='TAKEN',NOW(),NULL),IF(?='MISSED',NOW(),NULL),NOW(),NOW()"
      : "?,?,?,?,?,CONCAT(?,' ',?),IF(?='TAKEN',NOW(),NULL),IF(?='MISSED',NOW(),NULL),NOW(),NOW()";
    const values = includeOccurrenceId
      ? [row.occurrenceId, row.userId, row.medicationId, row.date, row.time, row.status, row.date, row.time, row.status, row.status]
      : [row.userId, row.medicationId, row.date, row.time, row.status, row.date, row.time, row.status, row.status];
    const [result] = await query<{ insertId: number }>(db,
      `INSERT INTO intake_logs (${columns}) VALUES (${valuesSql})
       ON DUPLICATE KEY UPDATE id=LAST_INSERT_ID(id)`, values);
    let persistedId = Number(result.insertId);
    if (!persistedId && row.occurrenceId !== null) {
      const [persisted] = await query<Json[]>(db, "SELECT id FROM intake_logs WHERE occurrence_id=? FOR UPDATE", [row.occurrenceId]);
      persistedId = Number(persisted[0]?.id || 0);
    }
    if (!persistedId) throw new Error("Intake log insert did not return its identity");
    // A concurrent insert may have won the unique occurrence key. Keep any
    // terminal state; transition only a previously pending row. A separate
    // assignment avoids mixing TiDB's connection and table collations in a
    // string-valued IF expression during ON DUPLICATE KEY UPDATE.
    await query(db,
      `UPDATE intake_logs SET taken_time=IF(?='TAKEN',NOW(),taken_time),
         missed_time=IF(?='MISSED',NOW(),missed_time),status=?,updated_at=NOW()
       WHERE id=? AND status='PENDING'`, [row.status, row.status, row.status, persistedId]);
    return { insertId: persistedId };
  };
  if (row.occurrenceId == null) return execute(false);
  try {
    return await execute(true);
  } catch (error) {
    // A partially migrated production schema may already have notification
    // tables while intake_logs still lacks its nullable occurrence link.
    if (!columnMissing(error, "occurrence_id")) throw error;
    return execute(false);
  }
}

// Cleans up a medication's auxiliary notification-era rows prior to deleting the
// medication itself. Runs inside the caller's transaction. Each auxiliary table
// is optional: on a legacy deployment that never ran database-migrations.sql the
// table is absent, which we tolerate ONLY when the error confirms THAT specific
// table is missing. Any other SQL error propagates so the transaction rolls back
// and the request is NOT reported as a success.
async function deleteMedicationAux(db: any, medicationId: unknown) {
  try {
    await query(db, "UPDATE push_delivery_attempts SET outcome='OBSOLETE',next_attempt_at=NULL WHERE medication_id=? AND outcome IN ('CLAIMED','RETRY')", [medicationId]);
  } catch (error) {
    if (!optionalTableMissing(error, "push_delivery_attempts")) throw error;
  }
  // dose_occurrences references medications; the migration adds ON DELETE
  // CASCADE, but a partially-migrated DB may hold referencing rows that would
  // block the medication delete. Remove them explicitly, tolerating only a
  // confirmed-missing dose_occurrences table.
  try {
    await query(db, "DELETE FROM dose_occurrences WHERE medication_id=?", [medicationId]);
  } catch (error) {
    if (!optionalTableMissing(error, "dose_occurrences")) throw error;
  }
}

// Finds the active, in-range medication whose schedule includes `localTime`,
// locked FOR UPDATE. Falls back to a schema without the notification-era
// `active` column ONLY when the error confirms that column is missing (legacy
// deployments); any other SQL error propagates.
async function findActiveScheduledMedication(db: any, medicationId: unknown, date: unknown, localTime: string): Promise<Json | undefined> {
  try {
    const [rows] = await query<Json[]>(db,
      "SELECT m.* FROM medications m JOIN medication_times mt ON mt.medication_id=m.id WHERE m.id=? AND m.active=1 AND m.start_date<=? AND (m.end_date IS NULL OR m.end_date>=?) AND TIME_FORMAT(mt.time_of_day,'%H:%i')=? LIMIT 1 FOR UPDATE",
      [medicationId, date, date, localTime]);
    return rows[0];
  } catch (error) {
    if (!medicationColumnMissing(error)) throw error;
    const [rows] = await query<Json[]>(db,
      "SELECT m.* FROM medications m JOIN medication_times mt ON mt.medication_id=m.id WHERE m.id=? AND m.start_date<=? AND (m.end_date IS NULL OR m.end_date>=?) AND TIME_FORMAT(mt.time_of_day,'%H:%i')=? LIMIT 1 FOR UPDATE",
      [medicationId, date, date, localTime]);
    return rows[0];
  }
}

function logSignupFailure(phase: string, error: unknown) {
  const e = error as {
    name?: unknown;
    code?: unknown;
    errno?: unknown;
    sqlState?: unknown;
  };

  console.error(
    JSON.stringify({
      operation: "auth.signup",
      sqlPhase: phase,
      errorType: typeof e.name === "string" ? e.name : "UnknownError",
      mysqlCode: typeof e.code === "string" && /^ER_[A-Z0-9_]+$/.test(e.code) ? e.code : undefined,
      mysqlErrno: typeof e.errno === "number" ? e.errno : undefined,
      sqlState: typeof e.sqlState === "string" && /^[0-9A-Z]{5}$/.test(e.sqlState) ? e.sqlState : undefined
    })
  );
}

async function loginBody(env: Env, user: User, sessionStartedAt = Math.floor(Date.now() / 1000)) {
  const now = Math.floor(Date.now() / 1000);
  const sessionEndsAt = sessionStartedAt + REFRESH;
  const accessExpiresAt = Math.min(now + ACCESS, sessionEndsAt);
  const base = { userId: Number(user.id), sub: normalizedEmail(user.email), authVersion: Number(user.auth_version ?? 0), sessionStartedAt, jti: crypto.randomUUID() };
  const dobStr = safeIsoDate(user.dob);
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    role: user.role,
    patientEmail: user.patient_email,
    phone: user.phone,
    dob: dobStr,
    gender: user.gender,
    emergencyContact: user.emergency_contact,
    acceptedTerms: Boolean(user.accepted_terms),
    timeZone: user.time_zone ?? null,
    language: accountLanguage(user.language_code),
    languageSyncAvailable: Object.hasOwn(user, "language_code"),
    accessToken: await jwt(env, { ...base, role: user.role, type: "access", exp: accessExpiresAt }),
    refreshToken: await jwt(env, { ...base, type: "refresh", exp: sessionEndsAt }),
    expiresIn: accessExpiresAt - now
  };
}

// ── BMI Helpers ─────────────────────────────────────────────────────────────
function buildBmiResponse(r: Json) {
  const cat = String(r.bmi_category || r.bmiCategory || "NORMAL").toUpperCase();
  const statusMap: Record<string, { status: string; color: string; suggestions: string[]; diet: string[] }> = {
    UNDERWEIGHT: {
      status: "Below Healthy Weight",
      color: "#3b82f6",
      suggestions: [
        "Focus on nutrient-dense foods to gain weight healthily",
        "Include protein-rich foods in every meal",
        "Consider strength training exercises to build muscle mass",
        "Eat more frequently with healthy snacks between meals",
        "Consult a nutritionist for a personalized meal plan"
      ],
      diet: [
        "Increase calorie intake with healthy fats (nuts, avocados, olive oil)",
        "Add protein shakes or smoothies between meals",
        "Include whole grains, lean meats, and dairy products",
        "Eat calorie-dense foods like nut butters and dried fruits",
        "Don't skip meals - aim for 5-6 smaller meals daily"
      ]
    },
    NORMAL: {
      status: "Healthy Weight",
      color: "#22c55e",
      suggestions: [
        "Maintain your current healthy lifestyle",
        "Continue balanced nutrition and regular exercise",
        "Stay hydrated with 8-10 glasses of water daily",
        "Get adequate sleep (7-9 hours) for optimal health",
        "Regular health check-ups to monitor your wellness"
      ],
      diet: [
        "Continue eating a variety of colorful fruits and vegetables",
        "Choose whole grains over refined carbohydrates",
        "Include lean proteins (fish, chicken, legumes)",
        "Limit added sugars and saturated fats",
        "Practice mindful eating and listen to hunger cues"
      ]
    },
    OVERWEIGHT: {
      status: "Above Healthy Weight",
      color: "#f59e0b",
      suggestions: [
        "Gradually increase physical activity to 150 minutes per week",
        "Focus on portion control and mindful eating",
        "Reduce intake of processed and high-calorie foods",
        "Include more vegetables and whole grains in your diet",
        "Consider consulting a healthcare professional for guidance"
      ],
      diet: [
        "Reduce portion sizes gradually",
        "Fill half your plate with vegetables at each meal",
        "Choose lean proteins and limit red meat",
        "Avoid sugary drinks - opt for water or unsweetened beverages",
        "Limit eating out and prepare more meals at home"
      ]
    },
    OBESE: {
      status: "Obesity Range",
      color: "#ef4444",
      suggestions: [
        "Consult a healthcare professional for a comprehensive health plan",
        "Start with small, sustainable lifestyle changes",
        "Focus on gradual weight reduction (0.5-1 kg per week)",
        "Consider working with a registered dietitian",
        "Regular monitoring of blood pressure and blood sugar levels"
      ],
      diet: [
        "Create a structured meal plan with professional guidance",
        "Eliminate processed foods and fast food",
        "Focus on high-fiber foods to increase satiety",
        "Practice meal prepping to avoid unhealthy choices",
        "Keep a food diary to track eating patterns"
      ]
    }
  };
  const info = statusMap[cat] || statusMap.NORMAL;
  return {
    id: r.id,
    userId: r.user_id || r.userId,
    height: Number(r.height),
    weight: Number(r.weight),
    bmiValue: Number(r.bmi_value || r.bmiValue),
    bmiCategory: cat,
    healthStatus: info.status,
    statusColor: info.color,
    healthSuggestions: info.suggestions,
    dietRecommendations: info.diet,
    createdAt: r.created_at || r.createdAt
  };
}

// ── Vitals Helpers ──────────────────────────────────────────────────────────
function classifyBp(sys?: number | null, dia?: number | null) {
  if (sys == null || dia == null) return null;
  if (sys < 90 || dia < 60) return "LOW";
  if (sys < 120 && dia < 80) return "NORMAL";
  if (sys < 130 && dia < 80) return "ELEVATED";
  if (sys < 140 || dia < 90) return "HIGH_STAGE1";
  return "HIGH_STAGE2";
}
function classifySugar(sugar?: number | null) {
  if (sugar == null) return null;
  if (sugar < 70) return "LOW";
  if (sugar <= 140) return "NORMAL";
  if (sugar <= 200) return "ELEVATED";
  return "HIGH";
}
function classifyHeartRate(hr?: number | null) {
  if (hr == null) return null;
  if (hr < 60) return "LOW";
  if (hr <= 100) return "NORMAL";
  return "HIGH";
}
function classifyTemp(temp?: number | null) {
  if (temp == null) return null;
  if (temp < 36.0) return "HYPOTHERMIA";
  if (temp <= 37.5) return "NORMAL";
  if (temp <= 38.5) return "LOW_FEVER";
  return "FEVER";
}

function buildVitalResponse(r: Json) {
  const bpSystolic = r.bp_systolic != null ? Number(r.bp_systolic) : null;
  const bpDiastolic = r.bp_diastolic != null ? Number(r.bp_diastolic) : null;
  const bloodSugar = r.blood_sugar != null ? Number(r.blood_sugar) : null;
  const weight = r.weight != null ? Number(r.weight) : null;
  const heartRate = r.heart_rate != null ? Number(r.heart_rate) : null;
  const temperature = r.temperature != null ? Number(r.temperature) : null;

  return {
    id: r.id,
    userId: r.user_id,
    bpSystolic,
    bpDiastolic,
    bloodSugar,
    weight,
    heartRate,
    temperature,
    notes: r.notes || null,
    recordedAt: r.recorded_at,
    bpStatus: classifyBp(bpSystolic, bpDiastolic),
    sugarStatus: classifySugar(bloodSugar),
    heartRateStatus: classifyHeartRate(heartRate),
    tempStatus: classifyTemp(temperature)
  };
}

function bufferToBase64(buffer: ArrayBuffer): string {
  if (typeof Buffer !== "undefined") {
    return Buffer.from(buffer).toString("base64");
  }
  const bytes = new Uint8Array(buffer);
  let binary = "";
  const len = bytes.byteLength;
  const chunkSize = 16384;
  for (let i = 0; i < len; i += chunkSize) {
    const end = Math.min(i + chunkSize, len);
    binary += String.fromCharCode.apply(null, Array.from(bytes.subarray(i, end)));
  }
  return btoa(binary);
}

// ── Web Push Notification Functions ─────────────────────────────────────────
function vapidConfig(env: Env) {
  if (!env.VAPID_PUBLIC_KEY || !env.VAPID_PRIVATE_KEY || !env.VAPID_EMAIL) {
    throw new Error("VAPID credentials not configured");
  }
  return {
    publicKey: env.VAPID_PUBLIC_KEY,
    privateKey: env.VAPID_PRIVATE_KEY,
    subject: env.VAPID_EMAIL.includes(":") ? env.VAPID_EMAIL : `mailto:${env.VAPID_EMAIL}`
  };
}

// Pure (outcome, error_category) -> patient-safe explanation mapping (design §4.2).
// Keyed on outcome, refined by error_category. No raw provider text, status,
// endpoint, token, or medication detail is ever interpolated — only the constant
// strings below. Any unmapped pair resolves to the default fallback so a new or
// null category never leaks a raw code or produces an empty string.
function explainFailure(outcome: string | null | undefined, category: string | null | undefined): string {
  const fallback = "A recent reminder had a problem DoseBuddy is still checking on.";
  switch (outcome) {
    case "RETRY":
      switch (category) {
        case "provider":
        case "provider-retryable":
          return "The push service was busy; DoseBuddy will try again shortly.";
        case "pre-dispatch":
          return "DoseBuddy couldn't start sending the last reminder and will try again.";
        case "push-preparation-failed":
          return "DoseBuddy had trouble preparing the last reminder and will try again.";
        case "lease-expired-before-dispatch":
          return "A reminder attempt timed out before sending; DoseBuddy will try again.";
        default:
          return fallback;
      }
    case "EXPIRED":
      // The real dose path passes no category on EXPIRED, so null resolves here too.
      return "This device's reminder registration expired. Re-enable reminders on this device.";
    case "FAILED":
      switch (category) {
        case "provider":
        case "provider-rejected":
          return "The push service rejected the last reminder. Try a test notification.";
        case "push-preparation-failed":
          return "DoseBuddy repeatedly failed to prepare the last reminder.";
        default:
          return fallback;
      }
    case "UNCERTAIN":
      switch (category) {
        case "dispatch-uncertain":
          return "A reminder was sent but delivery couldn't be confirmed.";
        case "lease-expired-after-dispatch":
          return "A reminder may have been sent; delivery couldn't be confirmed.";
        default:
          return fallback;
      }
    default:
      return fallback;
  }
}

function safePushDeviceLabel(userAgent: unknown): string {
  const ua = typeof userAgent === "string" ? userAgent : "";
  const device = /Android/i.test(ua) ? "Android"
    : /iPhone|iPad|iPod/i.test(ua) ? "iPhone/iPad"
      : /Windows/i.test(ua) ? "Windows"
        : /Macintosh|Mac OS/i.test(ua) ? "Mac"
          : /Linux/i.test(ua) ? "Linux" : "Browser";
  const browser = /EdgA?\//i.test(ua) || /EdgiOS/i.test(ua) ? "Edge"
    : /FxiOS|Firefox\//i.test(ua) ? "Firefox"
      : /CriOS|Chrome\//i.test(ua) ? "Chrome"
        : /Safari\//i.test(ua) ? "Safari" : "Browser";
  return `${device} · ${browser}`;
}

const mysqlDateTime = (date: Date) => isNaN(date.getTime()) ? "" : date.toISOString().slice(0, 23).replace("T", " ");
const mysqlDate = (value: unknown) => safeIsoDate(value) ?? "";

const PRESCRIPTION_PROMPT = `You are an expert Clinical Pharmacist and Medical Prescription Document Parser specializing in outpatient, inpatient, printed EHR summaries, and doctor prescriptions.

CRITICAL EXTRACTION & ORIENTATION RULES:
1. AUTOMATIC ORIENTATION & MULTI-PAGE UNDERSTANDING:
   - The document or image(s) may be in ANY orientation (0° upright, 90° clockwise, 180° inverted, 270° counter-clockwise, or photographed at an angle).
   - Determine reading orientation independently for each page/document.
   - Read all text in its true visual orientation. All uploaded pages/files belong to ONE SINGLE prescription.
   - EXTRACT EVERY MEDICINE you can read — do not skip medicines because they seem common or redundant.

2. TABLE & SCHEDULE DISSECTION (ROW-TO-COLUMN PRESERVATION):
   - In prescriptions with schedule tables containing columns such as [Medicine] | [Morning] | [Afternoon] | [Evening] | [Night] | [Instructions]:
     * A dosage value ("1", "0.5", "2", "✓", "½") in a column belongs ONLY to the medicine row on that exact same horizontal line.
     * Never shift timing values between rows.
     * Columns with "-", "–", "0", or empty mean that slot is NOT taken (value = 0).
   - Standard slot times:
     * Morning = 08:00
     * Afternoon = 13:00 / 14:00
     * Evening = 18:00
     * Night = 21:00
   - When schedule is written as text (e.g. "1-0-1", "BD", "TDS", "OD", "QID"):
     * OD / Once daily = Morning only (morning:1)
     * BD / BID / Twice daily = Morning + Night (morning:1, night:1)
     * TDS / TID / Three times daily = Morning + Afternoon + Night (morning:1, afternoon:1, night:1)
     * QID / Four times daily = Morning + Afternoon + Evening + Night (morning:1, afternoon:1, evening:1, night:1)
     * 1-0-1 = Morning + Night (morning:1, night:1)
     * 1-1-1 = Morning + Afternoon + Night (morning:1, afternoon:1, night:1)
     * 0-0-1 = Night only (night:1)
     * 1-0-0 = Morning only (morning:1)
     * Morning/Night = morning:1, night:1

3. ZERO HALLUCINATION POLICY:
   - Extract ONLY medications and instructions physically visible in the document.
   - If a medicine name is clearly printed/written, you MUST include it — do not skip readable medicines.
   - If a medicine name is illegible or unreadable, set needsVerification: true and confidence: 0.4.
   - Strip packaging terms like "15'S", "10'S", "TAB", "CAP", "SYR", "INJ" from the clean brand name, but preserve the strength (e.g. "ESOMAC 40MG").
   - Extract generic name if present in parentheses (e.g. "ESOMEPRAZOLE 40MG").
   - Never invent or guess medicine names — only extract what is physically visible.
   - Extract duration, start/end dates, total quantity, dose quantity and refill instructions only when visibly stated.
   - Copy a stated course such as "2 months" into duration exactly; leave durationDays null for months. Copy each medicine's own stated start date, normalizing unambiguous dates to YYYY-MM-DD. Do not use the visit date as a medicine start date unless explicitly instructed.
   - If a start date and month-based duration are stated, include both. Leave an unstated end date empty for patient review. Do not convert months to a guessed number of days.
   - For each medicine include sourceText with the exact nearby words showing its duration and dates, and sourcePage when the page number is clear. If the document says it has more pages than uploaded, report documentIncomplete: true.
   - Use null or empty values for missing facts. Do not invent a 7-day or 30-day course, a start date, or stock quantity.

Return ONLY a valid JSON object matching this schema:
{
  "medicines": [
    {
      "brandName": "string",
      "genericName": "string or empty",
      "strength": "string",
      "dosage": "string",
      "form": "string",
      "morning": 0,
      "afternoon": 0,
      "evening": 0,
      "night": 0,
      "foodInstruction": "string (e.g. Before meal, After meal, Before Breakfast, With food)",
      "startDate": "string or empty",
      "duration": "string",
      "durationDays": null,
      "endDate": "YYYY-MM-DD or empty",
      "quantityPerDose": null,
      "totalQuantity": null,
      "quantityUnit": "TABLET, CAPSULE, ML, BOTTLE, SACHET, DROP or empty",
      "refillInstructions": "string or empty",
      "confidence": 0.95,
      "nameConfidence": 0.95,
      "strengthConfidence": 0.95,
      "scheduleConfidence": 0.95,
      "durationConfidence": 0.95,
      "needsVerification": false,
      "possibleAlternatives": [],
      "sourceText": "string",
      "sourcePage": null
    }
  ],
  "patientName": "string or empty",
  "doctorName": "string or empty",
  "visitDate": "string or empty",
  "documentIncomplete": false
}`;

function extractJsonFromText(rawText: string): any {
  if (!rawText || !rawText.trim()) return null;
  let text = rawText.trim();
  text = text.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();

  try {
    return JSON.parse(text);
  } catch (e) {
    const firstBrace = text.indexOf("{");
    const lastBrace = text.lastIndexOf("}");
    if (firstBrace !== -1 && lastBrace !== -1 && lastBrace > firstBrace) {
      const sub = text.substring(firstBrace, lastBrace + 1);
      try {
        return JSON.parse(sub);
      } catch (e2) {
        const cleaned = sub.replace(/,\s*([}\]])/g, "$1");
        try {
          return JSON.parse(cleaned);
        } catch (e3) {}
      }
    }

    const firstBracket = text.indexOf("[");
    const lastBracket = text.lastIndexOf("]");
    if (firstBracket !== -1 && lastBracket !== -1 && lastBracket > firstBracket) {
      const sub = text.substring(firstBracket, lastBracket + 1);
      try {
        return JSON.parse(sub);
      } catch (e2) {
        const cleaned = sub.replace(/,\s*([}\]])/g, "$1");
        try {
          return JSON.parse(cleaned);
        } catch (e3) {}
      }
    }
  }
  return null;
}

function normalizePrescriptionResult(rawJson: string) {
  const parsed = extractJsonFromText(rawJson);
  let list: any[] = [];
  if (parsed) {
    if (Array.isArray(parsed)) {
      list = parsed;
    } else if (Array.isArray(parsed.medicines)) {
      list = parsed.medicines;
    } else if (Array.isArray(parsed.medications)) {
      list = parsed.medications;
    }
  }

  const normalized = list.map((m: any) => {
    const rawBrand = String(m.brandName || m.name || m.medicineName || m.drug || "").trim();
    const cleanBrand = rawBrand
      .replace(/^(?:TAB\.?|CAP\.?|SYR\.?|INJ\.?|OINT\.?|DRP\.?)\s+/i, "")
      .replace(/\b\d+['’]?[sS]\b/g, "")
      .replace(/\b(?:TAB|CAP|SYR|INJ)\b/gi, "")
      .replace(/\s+/g, " ")
      .trim();

    const genericName = String(m.genericName || "").replace(/^\((.*)\)$/, "$1").trim();
    const strength = String(m.strength || "").trim();
    const form = String(m.form || "").trim();
    const dosage = String(m.dosage || "").trim();
    
    const morning = Number(m.morning || 0);
    const afternoon = Number(m.afternoon || 0);
    const evening = Number(m.evening || 0);
    const night = Number(m.night || 0);

    const times: string[] = [];
    if (Array.isArray(m.times) && m.times.length > 0) {
      m.times.forEach((t: any) => {
        const normT = String(t).trim();
        if (/^\d{2}:\d{2}$/.test(normT)) times.push(normT);
        else if (/^\d:\d{2}$/.test(normT)) times.push("0" + normT);
      });
    }
    if (times.length === 0) {
      if (morning > 0) times.push("08:00");
      if (afternoon > 0) times.push("13:00");
      if (evening > 0) times.push("18:00");
      if (night > 0) times.push("21:00");
    }

    const scheduleList: { timeOfDay: string; quantity: number; time: string }[] = [];
    if (morning > 0)   scheduleList.push({ timeOfDay: "morning", quantity: morning, time: "08:00" });
    if (afternoon > 0) scheduleList.push({ timeOfDay: "afternoon", quantity: afternoon, time: "13:00" });
    if (evening > 0)   scheduleList.push({ timeOfDay: "evening", quantity: evening, time: "18:00" });
    if (night > 0)     scheduleList.push({ timeOfDay: "night", quantity: night, time: "21:00" });

    const foodInstruction = String(m.foodInstruction || m.food_instruction || m.instructions || "").trim();

    const course = prescriptionCourse(m);
    const durationDays = course.durationDays;
    const durationStr = String(m.duration || (m.duration_value && m.duration_unit ? `${m.duration_value} ${m.duration_unit}` : "")).trim();
    const quantityPerDose = Number.isFinite(Number(m.quantityPerDose)) && Number(m.quantityPerDose) > 0 ? Number(m.quantityPerDose) : null;
    const totalQuantity = Number.isFinite(Number(m.totalQuantity)) && Number(m.totalQuantity) > 0 ? Number(m.totalQuantity) : null;
    const quantityUnit = STOCK_UNITS.includes(m.quantityUnit) ? m.quantityUnit : null;

    const nameConf = typeof m.nameConfidence === "number" ? m.nameConfidence : (typeof m.name_confidence === "number" ? m.name_confidence : (typeof m.confidence === "number" ? m.confidence : 0.9));
    const strengthConf = typeof m.strengthConfidence === "number" ? m.strengthConfidence : (typeof m.strength_confidence === "number" ? m.strength_confidence : nameConf);
    const schedConf = typeof m.scheduleConfidence === "number" ? m.scheduleConfidence : (typeof m.schedule_confidence === "number" ? m.schedule_confidence : nameConf);
    const durConf = typeof m.durationConfidence === "number" ? m.durationConfidence : (typeof m.duration_confidence === "number" ? m.duration_confidence : nameConf);
    const overallConf = typeof m.confidence === "number" ? m.confidence : Math.min(nameConf, strengthConf, schedConf, durConf);

    const needsVerify = Boolean(m.needsVerification || m.needs_confirmation || course.ambiguous || !course.startDate || !course.endDate || overallConf < 0.65 || nameConf < 0.65 || !cleanBrand || !dosage);
    const displayName = cleanBrand ? (strength && !cleanBrand.toLowerCase().includes(strength.toLowerCase()) ? `${cleanBrand} ${strength}` : cleanBrand) : "Unknown Medicine";

    return {
      name: cleanBrand || "Unknown Medicine",
      brandName: cleanBrand,
      genericName: genericName,
      medicineName: displayName,
      strength: strength,
      dosage: dosage,
      form: form,
      morning: morning,
      afternoon: afternoon,
      evening: evening,
      night: night,
      schedule: scheduleList,
      foodInstruction: foodInstruction,
      instructions: foodInstruction,
      startDate: course.startDate || "",
      endDate: course.endDate || "",
      duration: durationStr || (durationDays ? `${durationDays} Days` : ""),
      durationDays: durationDays,
      quantityPerDose,
      totalQuantity,
      quantityUnit,
      refillInstructions: typeof m.refillInstructions === "string" ? m.refillInstructions.slice(0, 500) : "",
      times: times,
      confidence: Math.round(overallConf * 100) / 100,
      nameConfidence: Math.round(nameConf * 100) / 100,
      strengthConfidence: Math.round(strengthConf * 100) / 100,
      scheduleConfidence: Math.round(schedConf * 100) / 100,
      durationConfidence: Math.round(durConf * 100) / 100,
      needsVerification: needsVerify,
      needs_confirmation: needsVerify,
      possibleAlternatives: Array.isArray(m.possibleAlternatives) ? m.possibleAlternatives : [],
      sourceText: String(m.sourceText || m.source_text || "").trim().slice(0, 1000),
      sourcePage: Number.isInteger(Number(m.sourcePage)) && Number(m.sourcePage) > 0 ? Number(m.sourcePage) : null
    };
  });

  return {
    medicines: normalized,
    patientName: parsed?.patientName || parsed?.patient_name || "",
    doctorName: parsed?.doctorName || parsed?.doctor_name || "",
    visitDate: parsed?.visitDate || parsed?.visit_date || "",
    disclaimer: "AI-assisted extraction — please verify all medicines, dosage, timing and duration against your prescription before saving.",
    extractedCount: normalized.length,
    documentIncomplete: parsed?.documentIncomplete === true
  };
}

function mergeExtractedResults(results: Array<{ medicines: any[]; patientName?: string; doctorName?: string; visitDate?: string; documentIncomplete?: boolean }>) {
  const mergedMeds: any[] = [];
  let patientName = "";
  let doctorName = "";
  let visitDate = "";

  function getMedKey(med: any): string {
    const raw = String(med.brandName || med.name || med.medicineName || "").toLowerCase();
    const clean = raw.replace(/[^a-z0-9]/g, "");
    const str = String(med.strength || "").toLowerCase().replace(/[^a-z0-9]/g, "");
    return `${clean}__${str}`;
  }

  for (const res of results) {
    if (!patientName && res.patientName) patientName = res.patientName;
    if (!doctorName && res.doctorName) doctorName = res.doctorName;
    if (!visitDate && res.visitDate) visitDate = res.visitDate;

    if (Array.isArray(res.medicines)) {
      for (const med of res.medicines) {
        if (!med.brandName && !med.name && !med.medicineName) continue;
        const key = getMedKey(med);

        const existingIdx = mergedMeds.findIndex(m => {
          const exKey = getMedKey(m);
          if (exKey === key && key !== "__") return true;

          // Fuzzy match on core medicine name if strength matches or is absent
          const nameA = String(m.brandName || m.name || "").toLowerCase().replace(/[^a-z]/g, "");
          const nameB = String(med.brandName || med.name || "").toLowerCase().replace(/[^a-z]/g, "");
          if (nameA && nameB && (nameA === nameB || nameA.includes(nameB) || nameB.includes(nameA))) {
            const strA = String(m.strength || "").toLowerCase().replace(/[^a-z0-9]/g, "");
            const strB = String(med.strength || "").toLowerCase().replace(/[^a-z0-9]/g, "");
            return !strA || !strB || strA === strB;
          }
          return false;
        });

        if (existingIdx !== -1) {
          const existing = mergedMeds[existingIdx];
          // Merge fields, picking non-empty / richer data
          const mergedItem = {
            ...existing,
            brandName: existing.brandName || med.brandName,
            genericName: existing.genericName || med.genericName,
            strength: existing.strength || med.strength,
            dosage: existing.dosage || med.dosage,
            form: existing.form || med.form,
            foodInstruction: (existing.foodInstruction && existing.foodInstruction !== "Before meal") ? existing.foodInstruction : (med.foodInstruction || existing.foodInstruction),
            morning: Boolean(existing.morning || med.morning),
            afternoon: Boolean(existing.afternoon || med.afternoon),
            evening: Boolean(existing.evening || med.evening),
            night: Boolean(existing.night || med.night),
            durationDays: existing.durationDays && med.durationDays && existing.durationDays !== med.durationDays ? null : (existing.durationDays ?? med.durationDays),
            duration: existing.duration || med.duration,
            startDate: existing.startDate && med.startDate && existing.startDate !== med.startDate ? "" : (existing.startDate || med.startDate),
            endDate: existing.endDate && med.endDate && existing.endDate !== med.endDate ? "" : (existing.endDate || med.endDate),
            totalQuantity: existing.totalQuantity || med.totalQuantity,
            quantityPerDose: existing.quantityPerDose || med.quantityPerDose,
            quantityUnit: existing.quantityUnit || med.quantityUnit,
            refillInstructions: existing.refillInstructions || med.refillInstructions,
            needsVerification: existing.needsVerification || med.needsVerification ||
              Boolean(existing.durationDays && med.durationDays && existing.durationDays !== med.durationDays) ||
              Boolean(existing.duration && med.duration && String(existing.duration).toLowerCase() !== String(med.duration).toLowerCase()) ||
              Boolean(existing.endDate && med.endDate && existing.endDate !== med.endDate) ||
              Boolean(existing.startDate && med.startDate && existing.startDate !== med.startDate),
            confidence: Math.max(existing.confidence || 0, med.confidence || 0),
            nameConfidence: Math.max(existing.nameConfidence || 0, med.nameConfidence || 0),
            sourceText: [existing.sourceText, med.sourceText].filter(Boolean).join(" | ").slice(0, 1000),
            sourcePage: existing.sourcePage === med.sourcePage ? existing.sourcePage : null
          };

          const combinedTimes = Array.from(new Set([...(existing.times || []), ...(med.times || [])]));
          mergedItem.times = combinedTimes;
          mergedMeds[existingIdx] = mergedItem;
        } else {
          mergedMeds.push(med);
        }
      }
    }
  }

  return {
    medicines: mergedMeds,
    patientName,
    doctorName,
    visitDate,
    disclaimer: "AI-assisted extraction — please verify all medicines, dosage, timing and duration against your prescription before saving.",
    extractedCount: mergedMeds.length,
    documentIncomplete: results.some(result => result.documentIncomplete === true)
  };
}

async function parsePrescriptionWithAi(env: Env, base64: string, mimeType: string, textContent?: string) {
  let rawJson = "";

  // 1. Try Gemini Vision / Document understanding if API key is available
  if (env.GEMINI_API_KEY && base64) {
    // gemini-2.0-flash and gemini-1.5-* were shut down June 2026. Use current stable models.
    const models = [env.GEMINI_MODEL || "gemini-2.5-flash", "gemini-2.5-flash-lite"];
    for (const model of models) {
      // Retry once on 503 (transient overload) before trying next model
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const resp = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${env.GEMINI_API_KEY}`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            signal: AbortSignal.timeout(20000), // 20s < 60s frontend timeout so Worker always responds first
            body: JSON.stringify({
              contents: [{
                parts: [
                  { text: PRESCRIPTION_PROMPT },
                  { inlineData: { mimeType: mimeType || "image/jpeg", data: base64 } }
                ]
              }],
              generationConfig: {
                temperature: 0.0
              }
            })
          });
          if (resp.ok) {
            const data = await resp.json<any>();
            const candidate = data.candidates?.[0]?.content?.parts?.[0]?.text;
            if (candidate && candidate.trim()) {
              rawJson = candidate.trim();
              console.log(`[Prescription] Gemini ${model} returned ${candidate.length} chars`);
              break;
            } else {
              const finishReason = data.candidates?.[0]?.finishReason || "unknown";
              console.warn(`[Prescription] Gemini ${model} empty candidate. finishReason=${finishReason}`);
              break; // empty candidate won't improve on retry — try next model
            }
          } else if (resp.status === 503 && attempt === 0) {
            console.warn(`[Prescription] Gemini ${model} 503 on attempt ${attempt+1}, retrying...`);
            await new Promise(r => setTimeout(r, 1000));
            continue; // retry once
          } else {
            // Upstream bodies can echo health text or other submitted content.
            // Keep provider diagnostics out of Worker logs.
            console.warn(`[Prescription] Gemini ${model} HTTP ${resp.status}`);
            break; // non-retryable error — try next model
          }
        } catch (err: any) {
          if (err?.name === "TimeoutError") {
            console.warn(`[Prescription] Gemini ${model} timed out after 25s`);
          } else {
            console.error(`[Prescription] Gemini model ${model} request failed`, err instanceof Error ? err.name : "unknown");
          }
          break; // error — try next model
        }
      }
      if (rawJson) break; // got result — stop trying models
    }
  }

  // 2. Fallback to Groq Vision ONLY for images (Groq does not support application/pdf)
  const isImage = (mimeType || "").startsWith("image/");
  if (!rawJson && env.GROQ_API_KEY && base64 && isImage) {
    const visionModels = ["llama-3.2-90b-vision-preview", "llama-3.2-11b-vision-preview"];
    for (const vModel of visionModels) {
      try {
        const resp = await fetch("https://api.groq.com/openai/v1/chat/completions", {
          method: "POST",
          headers: {
            authorization: `Bearer ${env.GROQ_API_KEY}`,
            "content-type": "application/json"
          },
          body: JSON.stringify({
            model: vModel,
            messages: [{
              role: "user",
              content: [
                { type: "text", text: PRESCRIPTION_PROMPT },
                { type: "image_url", image_url: { url: `data:${mimeType || "image/jpeg"};base64,${base64}` } }
              ]
            }],
            temperature: 0.0,
            response_format: { type: "json_object" }
          })
        });
        if (resp.ok) {
          const data = await resp.json<any>();
          const content = data.choices?.[0]?.message?.content;
          if (content && content.trim()) {
            rawJson = content.trim();
            break;
          }
        }
      } catch (err) {
        console.error(`Groq vision model ${vModel} request failed`, err instanceof Error ? err.name : "unknown");
      }
    }
  }

  // 3. Fallback to Groq Text if text was provided and no vision result
  if (!rawJson && env.GROQ_API_KEY && textContent) {
    try {
      const resp = await fetch("https://api.groq.com/openai/v1/chat/completions", {
        method: "POST",
        headers: {
          authorization: `Bearer ${env.GROQ_API_KEY}`,
          "content-type": "application/json"
        },
        body: JSON.stringify({
          model: env.GROQ_MODEL || "openai/gpt-oss-20b",
          messages: [
            { role: "system", content: PRESCRIPTION_PROMPT },
            { role: "user", content: `Prescription text:\n${textContent}` }
          ],
          temperature: 0.0,
          response_format: { type: "json_object" }
        })
      });
      if (resp.ok) {
        const data = await resp.json<any>();
        rawJson = data.choices?.[0]?.message?.content?.trim() || "";
      }
    } catch (err) {
      console.error("Groq text extraction request failed", err instanceof Error ? err.name : "unknown");
    }
  }

  return normalizePrescriptionResult(rawJson);
}

async function parsePrescriptionBatchWithAi(
  env: Env,
  items: Array<{ base64: string; mimeType: string; textContent: string }>
) {
  if (items.length === 0) {
    return normalizePrescriptionResult("");
  }

  const validMedia = items.filter(i => i.base64 && i.base64.trim().length > 0);

  // Unified multi-file/multi-page single call first
  if (env.GEMINI_API_KEY && validMedia.length > 0) {
    // gemini-2.0-flash and gemini-1.5-* were shut down June 2026. Use current stable models.
    const models = [env.GEMINI_MODEL || "gemini-2.5-flash", "gemini-2.5-flash-lite"];
    for (const model of models) {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const parts: any[] = [
            {
              text: PRESCRIPTION_PROMPT + (validMedia.length > 1
                ? `\n\nMULTI-PAGE NOTE: The user has uploaded ${validMedia.length} files/pages belonging to ONE SINGLE prescription. Consolidate medications across all pages, preserve row-level schedule table assignments, deduplicate repeating items, and return one unified JSON result.`
                : "")
            }
          ];

          for (const item of validMedia) {
            parts.push({
              inlineData: {
                mimeType: item.mimeType || "image/jpeg",
                data: item.base64
              }
            });
          }

          const resp = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${env.GEMINI_API_KEY}`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            signal: AbortSignal.timeout(20000), // 20s < 60s frontend timeout so Worker always responds first
            body: JSON.stringify({
              contents: [{ parts }],
              generationConfig: { temperature: 0.0 }
            })
          });

          if (resp.ok) {
            const data = await resp.json<any>();
            const candidate = data.candidates?.[0]?.content?.parts?.[0]?.text;
            if (candidate && candidate.trim()) {
              const unifiedResult = normalizePrescriptionResult(candidate.trim());
              console.log(`[Prescription] Batch Gemini ${model}: ${unifiedResult.medicines?.length ?? 0} medicines extracted`);
              if (unifiedResult.medicines && unifiedResult.medicines.length > 0) {
                return unifiedResult;
              }
            } else {
              const finishReason = data.candidates?.[0]?.finishReason || "unknown";
              console.warn(`[Prescription] Batch Gemini ${model} empty candidate finishReason=${finishReason}`);
            }
            break; // no point retrying an empty/zero result
          } else if (resp.status === 503 && attempt === 0) {
            console.warn(`[Prescription] Batch Gemini ${model} 503, retrying...`);
            await new Promise(r => setTimeout(r, 1000));
            continue;
          } else {
            console.warn(`[Prescription] Batch Gemini ${model} HTTP ${resp.status}`);
            break;
          }
        } catch (err: any) {
          if (err?.name === "TimeoutError") {
            console.warn(`[Prescription] Batch Gemini ${model} timed out after 25s`);
          } else {
            console.error(`[Prescription] Batch Gemini ${model} request failed`, err instanceof Error ? err.name : "unknown");
          }
          break;
        }
      }
    }
  }

  // Fallback: Parse each page/item individually and merge results
  const individualResults = await Promise.all(
    items.map(item => parsePrescriptionWithAi(env, item.base64, item.mimeType, item.textContent))
  );

  return mergeExtractedResults(individualResults);
}

// ── Unified AI Assistant Functions ──────────────────────────────────────

function containsUrgentSymptoms(message: string): boolean {
  return detectEmergencyRisk(message) !== null;
}

function createUrgentWarningResponse(message: string, conversationId: string, conversationState: any): any {
  const warningMessage = "⚠️ **URGENT MEDICAL ATTENTION NEEDED**\n\n" +
    "Based on your symptoms, you should seek immediate medical care or contact emergency services.\n\n" +
    "🚨 **If this is a medical emergency:**\n" +
    "• Call your local emergency number\n" +
    "• Go to the nearest emergency room\n" +
    "• Contact your healthcare provider immediately\n\n" +
    "DoseBuddy cannot provide emergency medical assistance. Please seek professional help right away.";

  return {
    messageType: "URGENT_WARNING",
    intent: "EMERGENCY",
    conversationId,
    conversationState,
    message: warningMessage,
    requiresAction: true,
    actionType: "EMERGENCY_GUIDANCE",
    riskSignal: { level: "POSSIBLE_EMERGENCY", source: "RULES" }
  };
}

const MEDICINE_REFERENCE_MARKER = "__UNRESOLVED_MEDICINE_REFERENCE__";

function isQuestionOrPredicatePhrase(phrase: string): boolean {
  if (!phrase || typeof phrase !== "string") return false;
  const lower = phrase.trim().toLowerCase().replace(/[.,!?;:]+$/, "");
  if (/^(?:what|why|how|when|where|who|is|are|can|could|should|would|does|do|did|tell|explain|show|give|so\s+what)\b/i.test(lower)) {
    return true;
  }
  if (/\b(?:(?:main\s+)?purpose|uses?|benefits?|indications?|side\s+effects?|adverse\s+effects?|risks?|dangers?|dosage|dose|how\s+to\s+take|how\s+to\s+use|used\s+for|good\s+for|take\s+with|interact\s+with)\b/i.test(lower)) {
    return true;
  }
  return false;
}

function isPlausibleBareMedicineName(message: string): boolean {
  if (!message || typeof message !== "string") return false;
  const trimmed = message.trim().replace(/[.,!?;:]+$/, "");
  if (!trimmed) return false;
  const words = trimmed.split(/\s+/);
  if (words.length < 1 || words.length > 4) return false;
  const lower = trimmed.toLowerCase();
  const nonMedicineWords = [
    'hi', 'hello', 'hey', 'thanks', 'thank', 'yes', 'no', 'ok', 'okay', 'help', 'please',
    'what', 'why', 'how', 'when', 'where', 'who', 'i', 'me', 'my', 'you', 'it', 'is', 'am', 'are'
  ];
  if (words.length === 1 && nonMedicineWords.includes(lower)) return false;
  if (nonMedicineWords.includes(lower)) return false;
  if (isQuestionOrPredicatePhrase(trimmed)) return false;
  return /^[a-z0-9][a-z0-9'’\-. +/]*$/i.test(trimmed);
}

function isMedicinePronounOrReference(phrase: string): boolean {
  if (!phrase || typeof phrase !== "string") return false;
  const normalized = phrase.trim().toLowerCase().replace(/[.,!?;:]+$/, "");
  const referencePhrases = [
    "that medicine",
    "this medicine",
    "the medicine",
    "those medicines",
    "these medicines",
    "that medication",
    "this medication",
    "the medication",
    "those medications",
    "these medications",
    "that supplement",
    "this supplement",
    "the supplement",
    "those supplements",
    "these supplements",
    "that drug",
    "this drug",
    "the drug",
    "those drugs",
    "these drugs",
    "that pill",
    "this pill",
    "the pill",
    "those pills",
    "these pills",
    "that tablet",
    "this tablet",
    "the tablet",
    "those tablets",
    "these tablets",
    "that product",
    "this product",
    "the product",
    "those products",
    "these products",
    "it",
    "its",
    "that",
    "this",
    "them",
    "these",
    "those"
  ];
  if (referencePhrases.includes(normalized)) return true;

  if (/^(?:using\s+|taking\s+)?(?:that|this|the|those|these)\s+(?:medicine|medication|supplement|drug|pill|tablet|capsule|product)s?(?:\s+especially)?$/i.test(normalized)) {
    return true;
  }

  return false;
}

function resolveAntecedentMedicine(conversationState: any, history: Array<{ role: string; content: string }> = []): string | null {
  if (conversationState?.lastMedicineName && typeof conversationState.lastMedicineName === "string" && conversationState.lastMedicineName !== MEDICINE_REFERENCE_MARKER) {
    return conversationState.lastMedicineName;
  }
  if (conversationState?.activeTopic && typeof conversationState.activeTopic === "string" && conversationState.activeTopic !== MEDICINE_REFERENCE_MARKER) {
    return conversationState.activeTopic;
  }
  if (Array.isArray(history)) {
    for (let i = history.length - 1; i >= 0; i--) {
      const turn = history[i];
      if (turn && typeof turn.content === "string") {
        const text = turn.content.trim();
        if (isPlausibleBareMedicineName(text) && !isQuestionOrPredicatePhrase(text) && !isMedicinePronounOrReference(text)) {
          return text;
        }
        const extracted = extractMedicineName(text);
        if (extracted && extracted !== MEDICINE_REFERENCE_MARKER && !isMedicinePronounOrReference(extracted) && !isPersonalMedicationPhrase(extracted, text)) {
          return extracted;
        }
      }
    }
  }
  return null;
}

function detectIntent(message: string, userMedications: any[], conversationState: any = {}): string {
  if (!message || typeof message !== 'string') {
    return "GENERAL";
  }
  
  const lowerMessage = message.toLowerCase().trim();
  const words = lowerMessage.split(/\s+/);

  // If the previous turn asked for a medicine or supplement name, and this turn is not
  // an emergency, greeting, or symptom, route directly to MEDICINE_INFO.
  if (conversationState?.waitingForMedicineName) {
    const greetings = ['hi', 'hello', 'hey', 'thanks', 'thank', 'help', 'please'];
    if (!greetings.includes(lowerMessage) && !containsUrgentSymptoms(message)) {
      return "MEDICINE_INFO";
    }
  }

  // Handle single-word queries
  if (words.length === 1) {
    const word = words[0];
    
    // Check if it's a known medication name
    const medicineNames = ['zinc', 'aspirin', 'ibuprofen', 'acetaminophen', 'paracetamol', 'vitamins', 'iron', 'calcium'];
    if (medicineNames.includes(word) || userMedications.some(med => med.name?.toLowerCase().includes(word))) {
      return "MEDICINE_INFO";
    }
    
    // Check if it's a symptom
    const symptoms = ['headache', 'pain', 'nausea', 'fever', 'dizzy', 'tired', 'weak', 'sick', 'vomit', 'vomits', 'vomiting', 'diarrhea', 'diarrhoea', 'motions', 'cough'];
    if (symptoms.includes(word)) {
      return "SYMPTOM_CHECK";
    }
    
    // Greetings / filler / bare question words stay GENERAL.
    const nonMedicineWords = ['hi', 'hello', 'hey', 'thanks', 'thank', 'yes', 'no', 'ok', 'okay', 'help', 'please', 'what', 'why', 'how', 'who', 'when', 'where'];
    if (nonMedicineWords.includes(word)) {
      return "GENERAL";
    }

    // A single alphabetic token typed on its own is almost always a medicine/
    // supplement NAME the user wants to look up (e.g. "paniclips", "saridon").
    if (/^[a-z][a-z0-9'\-]*$/.test(word)) {
      return "MEDICINE_INFO";
    }

    // Anything else (punctuation, numerics) stays GENERAL for clarification.
    return "GENERAL";
  }
  
  // Enhanced medication-related query detection
  const medicineKeywords = ['medicine', 'medication', 'drug', 'pill', 'tablet', 'capsule', 'supplement', 'vitamin', 'zinc', 'aspirin', 'ibuprofen', 'acetaminophen', 'paracetamol'];
  const medicineActions = ['info', 'information', 'about', 'what', 'tell', 'explain', 'describe', 'learn'];
  
  const hasMedicineKeyword = medicineKeywords.some(keyword => lowerMessage.includes(keyword));
  const hasMedicineAction = medicineActions.some(action => lowerMessage.includes(action));
  
  // Strong, schedule-specific phrasing classifies as SCHEDULE on its own, even
  // without "take"/"taking" (e.g. "Show me today's medicine schedule"). These
  // triggers are scoped to schedule-specific wording so generic "time"/"when"
  // usage ("what time does ibuprofen peak") is NOT captured here.
  const schedulePhrases = [
    'my schedule', 'medicine schedule', 'medication schedule', 'dose schedule',
    "today's schedule", 'todays schedule', 'review my schedule', 'my medication list schedule'
  ];
  const hasSchedulePhrase = schedulePhrases.some(phrase => lowerMessage.includes(phrase));
  const hasScheduleWord = lowerMessage.includes('schedule');
  const hasShowVerb = ['show', 'see', 'view'].some(v => lowerMessage.includes(v));
  if (hasSchedulePhrase ||
      (hasScheduleWord && (hasShowVerb || lowerMessage.includes('today'))) ||
      lowerMessage.includes('when do i take') || lowerMessage.includes('when should i take')) {
    return "SCHEDULE";
  }

  // Symptom detection
  const symptomKeywords = ['symptom', 'symptoms', 'pain', 'pains', 'ache', 'aches', 'hurt', 'sore', 'sick', 'nausea', 'dizzy', 'fever', 'headache', 'stomach', 'chest', 'back', 'joint', 'muscle', 'body', 'vomit', 'throwing up', 'threw up', 'diarrhea', 'diarrhoea', 'motions', 'loose stool', 'loose stools', 'cramp', 'cough'];
  const symptomIndicators = ['feel', 'feeling', 'have', 'having', 'experiencing', 'suffering', 'getting', 'been', 'facing', 'throwing up'];
  const temporalIndicators = ['for', 'since', 'from', 'days', 'hours', 'weeks', 'yesterday', 'today', 'ago'];
  
  const hasSymptom = symptomKeywords.some(keyword => lowerMessage.includes(keyword));
  const hasIndicator = symptomIndicators.some(indicator => lowerMessage.includes(indicator));
  const hasTemporal = temporalIndicators.some(temporal => lowerMessage.includes(temporal));
  const hasSeverity = /\b(mild|moderate|severe|intense|terrible|unbearable|slight|bad|worse)\b/.test(lowerMessage);

  // Check for side effect concerns
  if (lowerMessage.includes('side effect') || lowerMessage.includes('adverse') || lowerMessage.includes('reaction') ||
      (lowerMessage.includes('cause') && (hasMedicineKeyword || Boolean(conversationState?.lastMedicineName))) ||
      (lowerMessage.includes('after taking') || lowerMessage.includes('from taking'))) {
    return "SIDE_EFFECT";
  }

  // Check for interaction queries
  if ((lowerMessage.includes('interact') || lowerMessage.includes('interaction') || 
       lowerMessage.includes('together') || lowerMessage.includes('combine') || 
       lowerMessage.includes('mix') || lowerMessage.includes('with')) && (hasMedicineKeyword || Boolean(conversationState?.lastMedicineName))) {
    return "INTERACTION";
  }

  // Check for schedule/dosage questions
  if ((lowerMessage.includes('schedule') || lowerMessage.includes('when') || 
       lowerMessage.includes('time') || lowerMessage.includes('dose') || 
       lowerMessage.includes('dosage') || lowerMessage.includes('how often') ||
       lowerMessage.includes('missed') || lowerMessage.includes('miss')) && 
      (lowerMessage.includes('take') || lowerMessage.includes('taking'))) {
    return "SCHEDULE";
  }

  // Check for prescription questions
  if (lowerMessage.includes('prescription') || lowerMessage.includes('prescribed') || 
      lowerMessage.includes('doctor said') || lowerMessage.includes('instructions')) {
    return "PRESCRIPTION";
  }

  if (hasMedicineKeyword && (hasMedicineAction || lowerMessage.includes('what is') || lowerMessage.includes('tell me'))) {
    return "MEDICINE_INFO";
  }

  // Follow-up query referencing a previous medicine in context
  if (Boolean(conversationState?.lastMedicineName || conversationState?.activeTopic) && (
      isMedicinePronounOrReference(lowerMessage) ||
      lowerMessage.includes('what is that') ||
      lowerMessage.includes('what is it') ||
      lowerMessage.includes('used for') ||
      lowerMessage.includes('what does it do') ||
      lowerMessage.includes('tell me more') ||
      lowerMessage.includes('purpose') ||
      lowerMessage.includes('how should i take') ||
      lowerMessage.includes('how do i take') ||
      lowerMessage.includes('how to take') ||
      lowerMessage.includes('how can i take') ||
      lowerMessage.includes('those tablets') ||
      lowerMessage.includes('these tablets') ||
      lowerMessage.includes('those pills') ||
      lowerMessage.includes('these pills')
  )) {
    return "MEDICINE_INFO";
  }

  // Check if message mentions any user medication by name
  if (userMedications.some(med => med.name && lowerMessage.includes(med.name.toLowerCase()))) {
    return "MEDICINE_INFO";
  }

  // "headache body pains" or "I have headache" or "feeling pain for 4 days"
  if (hasSymptom && (hasIndicator || hasTemporal || hasSeverity || words.length <= 4)) {
    return "SYMPTOM_CHECK";
  }

  // Bare medicine-name query (1-4 words, e.g. "Liv-52 DS", "vitamin d", "saridon tablet", "fish oil")
  if (isPlausibleBareMedicineName(lowerMessage) && !hasSymptom && !hasIndicator && !hasTemporal) {
    return "MEDICINE_INFO";
  }

  return "GENERAL";
}

function extractMedicineName(
  message: string,
  userMedications: any[] = [],
  conversationState: any = {},
  history: Array<{ role: string; content: string }> = []
): string | null {
  if (!message || typeof message !== "string") return null;
  const trimmed = message.trim();
  const lowerMessage = trimmed.toLowerCase();

  // Natural language query patterns
  const patterns = [
    /\bwhat\s+(?:is|are)\s+(?:the\s+)?(?:main\s+)?(?:purpose|uses?|benefits?|indications?|side\s+effects?|action)\s+of\s+(?:using\s+|taking\s+)?([\w\s'’\-.]+?)[.?!]?$/i,
    /\bwhy\s+(?:is|do\s+we\s+use|should\s+i\s+take)\s+([\w\s'’\-.]+?)[.?!]?$/i,
    /\bwhat\s+(?:is|are)\s+([\w\s'’\-.]+?)\s+(?:used|prescribed|indicated|good)\s+for\b/i,
    /\bwhat\s+does\s+([\w\s'’\-.]+?)\s+do\b/i,
    /\b(?:uses|benefits|indications)\s+of\s+([\w\s'’\-.]+?)[.?!]?$/i,
    /\btell\s+me\s+about\s+([\w\s'’\-.]+?)[.?!]?$/i,
    /\b(?:information|info|details)\s+(?:on|about)\s+([\w\s'’\-.]+?)[.?!]?$/i,
    /\bhow\s+does\s+([\w\s'’\-.]+?)\s+work\b/i,
    /\bhow\s+(?:should|do|can)\s+i\s+take\s+([\w\s'’\-.]+?)[.?!]?$/i,
    /\b(?:side\s+effects\s+of|adverse\s+effects\s+of)\s+([\w\s'’\-.]+?)[.?!]?$/i,
    /\bwhat\s+(?:is|are)\s+([\w\s'’\-.]+?)[.?!]?$/i,
    /\babout\s+([\w\s'’\-.]+?)[.?!]?$/i
  ];

  for (const pattern of patterns) {
    const match = message.match(pattern);
    if (match) {
      let candidate = match[1].trim();
      candidate = candidate.replace(/\s+(?:used|prescribed|indicated|good)\s+for$/i, "");
      candidate = candidate.replace(/\s+especially$/i, "");
      candidate = candidate.replace(/[.,!?;:]+$/, "").trim();

      if (isPersonalMedicationPhrase(candidate, message)) {
        return candidate;
      }

      if (isMedicinePronounOrReference(candidate)) {
        const resolved = resolveAntecedentMedicine(conversationState, history);
        return resolved || MEDICINE_REFERENCE_MARKER;
      }

      if (isQuestionOrPredicatePhrase(candidate)) {
        const resolved = resolveAntecedentMedicine(conversationState, history);
        if (resolved) {
          return resolved;
        }
        for (const med of userMedications) {
          if (med.name && candidate.toLowerCase().includes(med.name.toLowerCase())) {
            return med.name;
          }
        }
        return MEDICINE_REFERENCE_MARKER;
      }

      if (candidate.length > 0) {
        return candidate;
      }
    }
  }

  // Check if message is a pronoun/anaphoric question
  if (isMedicinePronounOrReference(trimmed) ||
      /\b(about\s+it|take\s+it|taking\s+it|its\s+uses|its\s+side\s+effects|does\s+it\s+have|is\s+it\s+safe|those\s+tablets|these\s+tablets|those\s+pills|these\s+pills|those\s+medicines|these\s+medicines)\b/i.test(lowerMessage)) {
    const resolved = resolveAntecedentMedicine(conversationState, history);
    return resolved || MEDICINE_REFERENCE_MARKER;
  }

  // Check if message contains any of user's current medications
  for (const med of userMedications) {
    const medName = med.name || "";
    if (medName && lowerMessage.includes(medName.toLowerCase())) {
      return medName;
    }
  }

  // If conversation was waiting for a medicine name
  if (conversationState?.waitingForMedicineName) {
    if (isPlausibleBareMedicineName(trimmed) && !isQuestionOrPredicatePhrase(trimmed)) {
      return trimmed;
    }
  }

  // Bare plausible medicine name
  if (isPlausibleBareMedicineName(trimmed) && !isQuestionOrPredicatePhrase(trimmed)) {
    return trimmed;
  }

  return null;
}

function isPersonalMedicationPhrase(name: string, message: string): boolean {
  // Detect when the extracted "medicine name" is actually a non-specific
  // pronoun/determiner phrase (e.g. "one of my medicines" from "Tell me about
  // one of my medicines") rather than a real product. Match a literal list of
  // such phrases (case-insensitive, trimmed); do NOT regex-match arbitrary
  // text, so real names like "zinc", "Lisinopril" or "paniclips" are never
  // caught. `message` is accepted for call-site symmetry and future use.
  if (!name || typeof name !== "string") return false;
  const normalized = name.trim().toLowerCase();
  if (!normalized) return false;
  const personalPhrases = [
    "one of my medicines",
    "one of my medications",
    "my medicines",
    "my medications",
    "my meds",
    "my pills",
    "my medicine",
    "my medication"
  ];
  return personalPhrases.includes(normalized);
}

function extractSymptoms(message: string): string[] {
  if (!message || typeof message !== 'string') {
    return [];
  }
  
  const lowerMessage = message.toLowerCase();
  const patterns: Array<[RegExp, string]> = [
    [/\bhead\s*aches?\b|\bheadaches?\b|\bmigraines?\b/i, "headache"],
    [/\b(?:vomit(?:ing|s|ed)?|throw(?:ing)?\s+up|threw\s+up|thrown\s+up|retch(?:ing|ed)?)\b/i, "vomiting"],
    [/\b(?:diarrh(?:ea|hoea)|loose\s+motions?|motions|loose\s+stools?|watery\s+stools?|frequent\s+(?:stools?|bowel\s+movements?))\b/i, "diarrhea"],
    [/\bbody\s+(?:pains?|aches?)\b|\bbody\s+pain(?:s)?\b/i, "body aches"],
    [/\bmuscle\s+(?:pains?|aches?)\b/i, "muscle aches"],
    [/\bjoint\s+(?:pains?|aches?)\b/i, "joint pain"],
    [/\bstomach\s+(?:pains?|aches?)\b|\babdominal\s+pain\b/i, "stomach pain"],
    [/\bchest\s+pain\b/i, "chest pain"], [/\bback\s+pain\b/i, "back pain"],
    [/\bfevers?\b|\btemperature\b/i, "fever"],
    [/\bnausea\b|\bnauseated\b|\bqueasy\b/i, "nausea"],
    [/\bdizz(?:y|iness)\b|\blightheaded\b/i, "dizziness"],
    [/\bfatigue\b|\btired\b/i, "fatigue"], [/\bweakness\b|\bweak\b/i, "weakness"],
    [/\bsore\b|\bhurting\b|\bhurt\b/i, "pain"], [/\bpains?\b|\baches?\b/i, "pain"],
    [/\bunwell\b|\bsick\b/i, "feeling unwell"]
  ];
  const found = new Set<string>();
  // Keep general pain/ache fallbacks out of the specific set so "stomach pain"
  // is not duplicated as both "stomach pain" and a second generic "pain".
  const specific = patterns.slice(0, 13);
  for (const [pattern, label] of specific) if (pattern.test(lowerMessage)) found.add(label);
  if (found.size === 0) for (const [pattern, label] of patterns.slice(13)) if (pattern.test(lowerMessage)) found.add(label);
  return [...found];
}

function extractSymptom(message: string): string | null {
  return extractSymptoms(message)[0] || null;
}

function extractDuration(message: string): { value: number; unit: string; text: string } | null {
  if (!message || typeof message !== 'string') {
    return null;
  }
  
  const lowerMessage = message.toLowerCase();
  
  // Patterns for duration extraction
  const patterns = [
    /(one|two|three|four|five|six|seven|eight|nine|ten)\s*(days?|hours?|hrs?|weeks?)/i,
    /(one|two|three|four|five|six|seven|eight|nine|ten)\s*(hours?|hrs?)/i,
    /(one|two|three|four|five|six|seven|eight|nine|ten)\s*(weeks?)/i,
    /(\d+)\s*(days?)/i,
    /(\d+)\s*(hours?|hrs?)/i,
    /(\d+)\s*(weeks?)/i,
    /(\d+)\s*(months?)/i,
    /(for|since|from)\s+(\d+)\s*(days?)/i,
    /(for|since|from)\s+(\d+)\s*(hours?|hrs?)/i,
    /(for|since|from)\s+(\d+)\s*(weeks?)/i,
    /(for|since|from)\s+(\d+)\s*(months?)/i,
    /past\s+(\d+)\s*(days?)/i,
    /last\s+(\d+)\s*(days?)/i
  ];
  
  for (const pattern of patterns) {
    const match = lowerMessage.match(pattern);
    if (match) {
      const wordNumbers: Record<string, number> = {one:1,two:2,three:3,four:4,five:5,six:6,seven:7,eight:8,nine:9,ten:10};
      const number = match.find((part, index) => index > 0 && (/^\d+$/.test(part || "") || part?.toLowerCase() in wordNumbers));
      const unit = match.find((part, index) => index > 0 && /^(day|days|hour|hours|hrs?|week|weeks|month|months)$/.test((part || "").toLowerCase()));
      const value = /^\d+$/.test(number || "") ? parseInt(number || "0", 10) : wordNumbers[(number || "").toLowerCase()] || 0;
      if (!value || !unit) continue;
      const normalizedMatchUnit = unit.toLowerCase();
      
      // Normalize units
      let normalizedUnit = 'days';
      if (normalizedMatchUnit.startsWith('hour')) normalizedUnit = 'hours';
      else if (normalizedMatchUnit.startsWith('week')) normalizedUnit = 'weeks';
      else if (normalizedMatchUnit.startsWith('month')) normalizedUnit = 'months';
      
      return {
        value,
        unit: normalizedUnit,
        text: match[0].trim()
      };
    }
  }
  
  return null;
}

function extractFactsFromMessage(message: string, userMedications: any[]): any {
  const facts: any = {};
  
  // Extract symptom
  const symptoms = extractSymptoms(message);
  if (symptoms.length) { facts.symptoms = symptoms; facts.symptom = symptoms.join(" and "); }
  
  // Extract duration
  const duration = extractDuration(message);
  if (duration) {
    facts.duration = duration.text;
    facts.durationDays = convertToDays(duration.value, duration.unit);
    facts.durationParsed = duration;
  }
  
  // Extract medicine name
  const medicine = extractMedicineName(message, userMedications);
  if (medicine) {
    facts.medicine = medicine;
  }
  
  // Extract severity indicators
  const severityKeywords = ['mild', 'moderate', 'severe', 'intense', 'terrible', 'unbearable', 'slight', 'bad', 'worse'];
  const lowerMessage = message.toLowerCase();
  
  const severityMatch = lowerMessage.match(/\b(mild|moderate|severe|intense|terrible|unbearable|slight|bad|worse)\b/);
  if (severityMatch) facts.severity = severityMatch[1];
  if (/\bnot sure\b|\bunsure\b|\bdon['’]?t know\b/i.test(lowerMessage)) facts.uncertain = true;
  
  return facts;
}

function convertToDays(value: number, unit: string): number {
  switch (unit) {
    case 'hours': return Math.round(value / 24 * 10) / 10; // Round to 1 decimal
    case 'days': return value;
    case 'weeks': return value * 7;
    case 'months': return value * 30; // Approximate
    default: return value;
  }
}

function createOption(id: string, text: string, description: string = ""): any {
  const option: any = { 
    id, 
    text,
    value: text  // Frontend expects option.value - use text as the value
  };
  if (description) {
    option.description = description;
  }
  return option;
}

function getActivityType(intent: string): string {
  switch (intent) {
    case "MEDICINE_INFO": return "AI_MEDICINE_INFO";
    case "SYMPTOM_CHECK": return "SYMPTOM_CHECK";
    case "SIDE_EFFECT": return "AI_SIDE_EFFECT_CHECK";
    case "INTERACTION": return "AI_INTERACTION_CHECK";
    case "PRESCRIPTION": return "AI_PRESCRIPTION_HELP";
    case "SCHEDULE": return "AI_SCHEDULE_INQUIRY";
    default: return "AI_HEALTH_ASSISTANCE";
  }
}

async function processMedicineInfoIntent(
  env: Env,
  message: string,
  conversationId: string,
  conversationState: any,
  userMedications: any[],
  history: Array<{ role: string; content: string }> = [],
  user?: any
): Promise<any> {
  const response: any = {
    intent: "MEDICINE_INFO",
    conversationId
  };

  const medicineName = extractMedicineName(message, userMedications, conversationState, history);
  let finalMedicineName = medicineName;

  // If the query was an anaphoric reference (e.g. "what is that medicine used for?")
  // but no antecedent medicine was in recent context/history, ask for clarification.
  if (finalMedicineName === MEDICINE_REFERENCE_MARKER) {
    response.messageType = "QUESTION";
    response.message = "Which medicine or supplement are you asking about? Please provide the name so I can share its uses and safety information.";
    response.questionType = "TEXT_INPUT";
    response.placeholder = "Enter medicine name...";
    conversationState.waitingForMedicineName = true;
    response.conversationState = conversationState;
    return response;
  }

  // Non-specific personal phrasing like "Tell me about one of my medicines"
  // extracts the literal phrase ("one of my medicines") as the medicine name.
  // That is not a real product, so do NOT ask the AI about a medicine literally
  // named that — offer the user's OWN medications for selection (or, with none
  // on file, say so without inventing one). Intent stays MEDICINE_INFO.
  if (finalMedicineName && isPersonalMedicationPhrase(finalMedicineName, message)) {
    if (userMedications.length > 0) {
      response.messageType = "QUESTION";
      response.message = "I can help you learn about medicines. Which medicine would you like to know about?";
      response.questionType = "MEDICINE_SELECTION";
      const questions = userMedications.map(med => ({
        id: med.id?.toString() || "unknown",
        text: `${med.name} (${med.dosage || "N/A"})`,
        value: med.name
      }));
      questions.push({
        id: "custom",
        text: "Other medicine not in my list",
        value: "custom"
      });
      response.questions = questions;
      conversationState.waitingForMedicineName = true;
      response.conversationState = conversationState;
      return response;
    }
    response.messageType = "RESPONSE";
    response.message = "You don't have any medicines saved in DoseBuddy yet. Add one using the 'Add Medicine' section, or tell me the name of a specific medicine or supplement you'd like to learn about.";
    conversationState.waitingForMedicineName = true;
    response.conversationState = conversationState;
    return response;
  }
  
  // Only show personal medication selection if:
  // 1. We couldn't identify any medicine name AND
  // 2. The user has medications AND  
  // 3. The query seems like it's asking about personal medications
  const lowerMessage = message.toLowerCase().trim();
  if (!finalMedicineName && userMedications.length > 0) {
    const personalIndicators = ['my medicine', 'my medication', 'my pills', 'medicines i take', 'medications i take', 'medicines am i taking', 'medications am i taking', 'am i taking'];
    const isPersonalQuery = personalIndicators.some(indicator => lowerMessage.includes(indicator));
    
    if (isPersonalQuery) {
      response.messageType = "QUESTION";
      response.message = "I can help you learn about medicines. Which medicine would you like to know about?";
      response.questionType = "MEDICINE_SELECTION";
      const questions = userMedications.map(med => ({
        id: med.id?.toString() || "unknown",
        text: `${med.name} (${med.dosage || "N/A"})`,
        value: med.name
      }));
      questions.push({
        id: "custom",
        text: "Other medicine not in my list",
        value: "custom"
      });
      response.questions = questions;
      conversationState.waitingForMedicineName = true;
      response.conversationState = conversationState;
      return response;
    }
  }
  
  if (!finalMedicineName) {
    // Ask for medicine name - but be more specific about what we're asking
    response.messageType = "QUESTION";
    response.message = "What specific medicine, supplement, or health topic would you like to learn about?";
    response.questionType = "TEXT_INPUT";
    response.placeholder = "Enter medicine name...";
    conversationState.waitingForMedicineName = true;
    response.conversationState = conversationState;
    return response;
  }
  
  // Save the identified medicine to conversationState for future follow-up turns
  conversationState.lastMedicineName = finalMedicineName;
  conversationState.activeTopic = finalMedicineName;
  conversationState.waitingForMedicineName = false;

  const isSpecificQuestion = !isPlausibleBareMedicineName(message) &&
    lowerMessage !== finalMedicineName.toLowerCase();

  let taskInstruction: string;
  if (isSpecificQuestion) {
    taskInstruction =
      `The user is asking about the medicine/supplement: "${finalMedicineName}".\n` +
      `Specific question: "${message}".\n` +
      `Provide a concise (2-4 sentences), non-diagnostic, educational answer addressing what "${finalMedicineName}" is used for or what the user asked about it. ` +
      `Do not diagnose, prescribe, provide unsupported dosing instructions, or guarantee health outcomes. ` +
      `If you do not recognize "${finalMedicineName}" as a known medicine or supplement, say clearly that you don't recognize it, ask the user to double-check the spelling or provide the brand/generic name, and do not fabricate details. ` +
      `Advise consulting a healthcare provider or pharmacist for personalized medical advice.`;
  } else {
    taskInstruction =
      `The user inquired about the medicine/supplement: "${finalMedicineName}".\n` +
      `Provide concise information about this medicine: what it is, common uses, common side effects, and safety guidance. ` +
      `Treat "${finalMedicineName}" strictly as a medicine/supplement name — do not split it into other words, ` +
      `do not interpret it as a symptom or emotion, and do not answer about an unrelated topic. ` +
      `If you do not recognize "${finalMedicineName}" as a known medicine or supplement, say clearly that you don't ` +
      `recognize it, ask the user to double-check the spelling or provide the brand/generic name, and do not fabricate details. ` +
      `Keep it concise and non-diagnostic, do not provide unsupported dosing instructions, and remind the user to confirm with their pharmacist or healthcare provider.`;
  }

  const chatMessages = buildConversationContext({
    user,
    userMedications,
    activeTopic: finalMedicineName,
    history,
    summary: conversationState?.summary,
    currentMessage: message,
    intentInstruction: taskInstruction
  });

  const aiResponse = await callAiChat(env, chatMessages);
  const medicineInfo = await aiResponse.text();
  
  response.messageType = "RESPONSE";
  response.message = medicineInfo;
  response.medicineName = finalMedicineName;
  conversationState.completed = true;
  response.conversationState = conversationState;
  
  return response;
}

// After severity is known, advance the symptom flow: ask about medication
// timing when the user has medications, otherwise produce the final analysis.
// Shared by the "severity" question handler and the first-interaction fast path
// (when symptom + duration + severity were all supplied in one message), so we
// never re-ask a question the user already answered.
function nextSymptomDetailQuestion(conversationState: any): { key: string; prompt: string; placeholder: string } | null {
  const symptoms: string[] = conversationState.reportedSymptoms || conversationState.extractedFacts?.symptoms || [];
  const symptomSet = new Set(symptoms.map(symptom => String(symptom).toLowerCase()));
  const asked = new Set<string>(conversationState.askedQuestions || []);
  const candidates: Array<{ key: string; applies: boolean; prompt: string; placeholder: string }> = [
    { key: "vomiting-hydration", applies: symptomSet.has("vomiting"), prompt: "Have you been able to keep liquids down?", placeholder: "For example: yes, no, or only small sips" },
    { key: "diarrhea-frequency", applies: symptomSet.has("diarrhea"), prompt: "About how many loose bowel movements have you had today?", placeholder: "Your best estimate is fine" },
    { key: "stomach-pain-location", applies: symptomSet.has("stomach pain"), prompt: "Where in your abdomen is the discomfort strongest?", placeholder: "Describe the area in your own words" },
    { key: "headache-vision", applies: symptomSet.has("headache"), prompt: "Have you noticed any vision changes with the headache?", placeholder: "Describe any changes, or say no" },
    { key: "fever-reading", applies: symptomSet.has("fever"), prompt: "Have you measured your temperature?", placeholder: "Share the reading if you have it" },
    { key: "dizziness-fainting", applies: symptomSet.has("dizziness"), prompt: "Have you fainted or felt close to fainting?", placeholder: "Describe what happened, or say no" }
  ];
  return candidates.find(candidate => candidate.applies && !asked.has(`symptom-detail:${candidate.key}`)) || null;
}

function askSymptomDetailQuestion(response: any, conversationState: any): boolean {
  const followup = nextSymptomDetailQuestion(conversationState);
  if (!followup) return false;
  conversationState.currentQuestion = "symptom-detail";
  conversationState.currentSymptomDetailKey = followup.key;
  conversationState.askedQuestions = [...new Set([...(conversationState.askedQuestions || []), `symptom-detail:${followup.key}`])];
  response.messageType = "QUESTION";
  response.questionType = "TEXT_INPUT";
  response.message = followup.prompt;
  response.placeholder = followup.placeholder;
  response.conversationState = conversationState;
  return true;
}

async function advanceAfterSeverity(env: Env, response: any, conversationState: any, conversationId: string, userMedications: any[]): Promise<any> {
  if (askSymptomDetailQuestion(response, conversationState)) return response;

  if (userMedications.length > 0) {
    conversationState.currentQuestion = "medication-timing";
    conversationState.askedQuestions = [...new Set([...(conversationState.askedQuestions || []), "medication-timing"])];

    response.messageType = "QUESTION";
    response.message = "Did these symptoms begin before or after a recent medicine dose?";
    response.questionType = "SINGLE_SELECT";

    response.questions = [
      createOption("before", "Before I started any medicine", ""),
      createOption("after-dose", "Soon after taking a dose", ""),
      createOption("hours-after", "Several hours after taking medicine", ""),
      createOption("independent", "It happens even when I don't take medicine", ""),
      createOption("not-sure", "I'm not sure about the timing", ""),
      createOption("custom", "Let me explain the timing", "")
    ];

    response.conversationState = conversationState;
    return response;
  }

  // No medications on file: proceed straight to the final analysis.
  conversationState.completed = true;
  return await generateSymptomAnalysis(env, conversationState, conversationId, userMedications);
}

async function processSymptomCheckIntent(env: Env, message: string, conversationId: string, conversationState: any, userMedications: any[]): Promise<any> {
  const response: any = {
    intent: "SYMPTOM_CHECK",
    conversationId
  };

  // Extract facts from the current message
  const facts = extractFactsFromMessage(message, userMedications);
  
  // Merge facts into conversation state, preserving existing information
  if (!conversationState.extractedFacts) {
    conversationState.extractedFacts = {};
  }
  const priorSymptoms = conversationState.extractedFacts.symptoms || (conversationState.extractedFacts.symptom ? [conversationState.extractedFacts.symptom] : []);
  if (facts.symptoms?.length) conversationState.extractedFacts.symptoms = [...new Set([...priorSymptoms, ...facts.symptoms])];
  
  // Merge non-symptom facts while retaining the symptom collection.
  Object.keys(facts).forEach(key => { if (key !== "symptom" && key !== "symptoms") conversationState.extractedFacts[key] = facts[key]; });
  if (conversationState.extractedFacts.symptoms?.length) {
    conversationState.reportedSymptoms = conversationState.extractedFacts.symptoms;
    conversationState.reportedSymptom = conversationState.extractedFacts.symptoms.join(" and ");
  }

  const currentQuestion = conversationState.currentQuestion;
  const extractedFacts = conversationState.extractedFacts;
  
  if (!currentQuestion) {
    // First interaction - extract what we can, then ask for missing info
    const symptom = (extractedFacts.symptoms || [extractedFacts.symptom]).filter(Boolean).join(" and ") || extractSymptom(message);
    const duration = extractedFacts.duration || extractedFacts.durationParsed;
    const severity = extractedFacts.severity;
    
    conversationState.reportedSymptom = symptom || message;
    conversationState.reportedSymptoms = extractedFacts.symptoms || (symptom ? [symptom] : []);
    conversationState.askedQuestions = conversationState.askedQuestions || [];

    // If the user already gave symptom + duration + severity in one message
    // (e.g. "I have mild stomach pain since 2 days"), do NOT re-ask what we
    // already know. Advance straight to medication-timing (or the final
    // analysis if they have no medications) so the flow isn't redundant.
    if (symptom && duration && severity) {
      conversationState.severity = severity;
      return advanceAfterSeverity(env, response, conversationState, conversationId, userMedications);
    }
    // If we have both symptom and duration, ask about severity
    else if (symptom && duration) {
      conversationState.currentQuestion = "severity"; conversationState.askedQuestions.push("severity");
      
      const durationText = extractedFacts.duration || `for ${extractedFacts.durationDays} days`;
      response.messageType = "QUESTION";
      response.message = `I understand you've been experiencing ${symptom} ${durationText}. How would you describe the severity?`;
      response.questionType = "SINGLE_SELECT";
      
      response.questions = [
        createOption("mild", "Mild", "Noticeable but manageable"),
        createOption("moderate", "Moderate", "Interfering with normal activities"),
        createOption("severe", "Severe", "Difficult to continue normal activities"),
        createOption("very-severe", "Very severe", "Extremely intense"),
        createOption("custom", "Describe it differently", "")
      ];
    }
    // If we have symptom but no duration, ask about duration
    else if (symptom && !duration) {
      conversationState.currentQuestion = "duration"; conversationState.askedQuestions.push("duration");
      
      response.messageType = "QUESTION";
      response.message = `I understand you're experiencing ${symptom}${severity ? `, with ${severity} severity` : ""}. How long have you been feeling this way?`;
      response.questionType = "SINGLE_SELECT";
      
      response.questions = [
        createOption("today", "Started today", ""),
        createOption("1-2-days", "1-2 days ago", ""),
        createOption("3-7-days", "3-7 days ago", ""),
        createOption("week-plus", "More than a week ago", ""),
        createOption("not-sure", "I'm not sure", ""),
        createOption("custom", "Other timeframe", "")
      ];
    }
    // If we don't have clear symptom info, ask for clarification
    else {
      conversationState.currentQuestion = "symptom-clarification";
      
      response.messageType = "QUESTION";
      response.message = "I want to help you with your symptoms. Could you describe what you're experiencing?";
      response.questionType = "TEXT_INPUT";
      response.placeholder = "Describe your symptoms...";
    }
    
    response.conversationState = conversationState;
    return response;
  }
  
  if (currentQuestion === "symptom-clarification") {
    // Re-extract facts from the clarification
    const newFacts = extractFactsFromMessage(message, userMedications);
    if (newFacts.symptoms?.length) conversationState.extractedFacts.symptoms = [...new Set([...(conversationState.extractedFacts.symptoms || []), ...newFacts.symptoms])];
    Object.keys(newFacts).forEach(key => { if (key !== "symptom" && key !== "symptoms") conversationState.extractedFacts[key] = newFacts[key]; });
    
    conversationState.reportedSymptom = (conversationState.extractedFacts.symptoms || []).join(" and ") || newFacts.symptom || message;
    
    if (newFacts.duration || newFacts.durationParsed) {
      // We now have duration, move to severity
      conversationState.currentQuestion = "severity";
      conversationState.askedQuestions = [...new Set([...(conversationState.askedQuestions || []), "severity"])];
      const symptom = conversationState.reportedSymptom || "these symptoms";
      const durationText = newFacts.duration || `for ${newFacts.durationDays} days`;
      
      response.messageType = "QUESTION";
      response.message = `I understand you've been experiencing ${symptom} ${durationText}. How would you describe the severity?`;
      response.questionType = "SINGLE_SELECT";
      
      response.questions = [
        createOption("mild", "Mild", "Noticeable but manageable"),
        createOption("moderate", "Moderate", "Interfering with normal activities"),
        createOption("severe", "Severe", "Difficult to continue normal activities"),
        createOption("very-severe", "Very severe", "Extremely intense"),
        createOption("custom", "Describe it differently", "")
      ];
    } else {
      // Still need duration info
      conversationState.currentQuestion = "duration";
      
      const symptom = conversationState.reportedSymptom || "these symptoms";
      response.messageType = "QUESTION";
      response.message = `Thank you for clarifying about ${symptom}. How long have you been experiencing this?`;
      response.questionType = "SINGLE_SELECT";
      
      response.questions = [
        createOption("today", "Started today", ""),
        createOption("1-2-days", "1-2 days ago", ""),
        createOption("3-7-days", "3-7 days ago", ""),
        createOption("week-plus", "More than a week ago", ""),
        createOption("not-sure", "I'm not sure", ""),
        createOption("custom", "Other timeframe", "")
      ];
    }
    
    response.conversationState = conversationState;
    return response;
  }
  
  if (currentQuestion === "severity") {
    if (facts.severity) { conversationState.severity = facts.severity; conversationState.extractedFacts.severity = facts.severity; }
    else if (facts.uncertain) conversationState.extractedFacts.severityUncertain = true;
    else { response.messageType="QUESTION"; response.message="Could you describe the severity as mild, moderate, or severe?"; response.conversationState=conversationState; return response; }

    return advanceAfterSeverity(env, response, conversationState, conversationId, userMedications);
  }
  
  if (currentQuestion === "duration") {
    conversationState.duration = facts.duration || message;
    
    // Try to extract duration from the response
    const durationFacts = facts.durationParsed || extractDuration(message);
    if (durationFacts) {
      conversationState.extractedFacts.duration = durationFacts.text;
      conversationState.extractedFacts.durationDays = convertToDays(durationFacts.value, durationFacts.unit);
      conversationState.extractedFacts.durationParsed = durationFacts;
    }
    
    if (facts.symptoms?.length) conversationState.extractedFacts.symptoms = [...new Set([...(conversationState.extractedFacts.symptoms || []), ...facts.symptoms])];
    conversationState.reportedSymptom = (conversationState.extractedFacts.symptoms || []).join(" and ") || conversationState.reportedSymptom;
    conversationState.reportedSymptoms = conversationState.extractedFacts.symptoms || [];
    if (conversationState.extractedFacts.severity) {
      conversationState.severity = conversationState.extractedFacts.severity;
      return advanceAfterSeverity(env, response, conversationState, conversationId, userMedications);
    }
    // Move to severity question
    conversationState.currentQuestion = "severity";
    conversationState.askedQuestions = [...new Set([...(conversationState.askedQuestions || []), "severity"])];
    
    response.messageType = "QUESTION";
    response.message = "How would you describe the severity of your symptoms?";
    response.questionType = "SINGLE_SELECT";
    
    response.questions = [
      createOption("mild", "Mild", "Noticeable but manageable"),
      createOption("moderate", "Moderate", "Interfering with normal activities"),
      createOption("severe", "Severe", "Difficult to continue normal activities"),
      createOption("very-severe", "Very severe", "Extremely intense"),
      createOption("custom", "Describe it differently", "")
    ];
    
    response.conversationState = conversationState;
    return response;
  }

  if (currentQuestion === "symptom-detail") {
    const detailKey = conversationState.currentSymptomDetailKey || "additional-detail";
    const answer = message.trim();
    if (!answer) {
      const followup = nextSymptomDetailQuestion({
        ...conversationState,
        askedQuestions: (conversationState.askedQuestions || []).filter((key: string) => key !== `symptom-detail:${detailKey}`)
      });
      response.messageType = "QUESTION";
      response.questionType = "TEXT_INPUT";
      response.message = followup?.prompt || "Could you share a little more about that symptom?";
      response.placeholder = followup?.placeholder || "Type your answer";
      response.conversationState = conversationState;
      return response;
    }
    conversationState.followupAnswers = { ...(conversationState.followupAnswers || {}), [detailKey]: answer };
    conversationState.extractedFacts.followupAnswers = { ...(conversationState.extractedFacts.followupAnswers || {}), [detailKey]: answer };
    delete conversationState.currentSymptomDetailKey;

    if (userMedications.length > 0) {
      conversationState.currentQuestion = "medication-timing";
      conversationState.askedQuestions = [...new Set([...(conversationState.askedQuestions || []), "medication-timing"])];
      response.messageType = "QUESTION";
      response.message = "Did these symptoms begin before or after a recent medicine dose?";
      response.questionType = "SINGLE_SELECT";
      response.questions = [
        createOption("before", "Before I started any medicine", ""),
        createOption("after-dose", "Soon after taking a dose", ""),
        createOption("hours-after", "Several hours after taking medicine", ""),
        createOption("independent", "It happens even when I don't take medicine", ""),
        createOption("not-sure", "I'm not sure about the timing", ""),
        createOption("custom", "Let me explain the timing", "")
      ];
      response.conversationState = conversationState;
      return response;
    }
    return await generateSymptomAnalysis(env, conversationState, conversationId, userMedications);
  }
  
  if (currentQuestion === "medication-timing") {
    conversationState.medicationTiming = message;
    conversationState.completed = true;
    
    // Generate final symptom analysis
    return await generateSymptomAnalysis(env, conversationState, conversationId, userMedications);
  }
  
  // Fallback - should not reach here normally
  conversationState.completed = true;
  return await generateSymptomAnalysis(env, conversationState, conversationId, userMedications);
}

async function generateSymptomAnalysis(env: Env, conversationState: any, conversationId: string, userMedications: any[]): Promise<any> {
  const response: any = {
    intent: "SYMPTOM_CHECK",
    conversationId,
    messageType: "RESPONSE"
  };
  
  const reportedSymptom = conversationState.reportedSymptom || "";
  const severity = conversationState.severity || "";
  const duration = conversationState.duration || "";
  const medicationTiming = conversationState.medicationTiming || "";
  
  // Build context for AI analysis
  let contextBuilder = `Patient reports: ${reportedSymptom}\n`;
  if (severity) contextBuilder += `Severity: ${severity}\n`;
  if (duration) contextBuilder += `Duration: ${duration}\n`;
  if (medicationTiming) contextBuilder += `Timing relative to medications: ${medicationTiming}\n`;
  for (const [key, value] of Object.entries(conversationState.followupAnswers || {})) {
    contextBuilder += `Patient-reported detail (${key}): ${String(value)}\n`;
  }
  
  if (userMedications.length > 0) {
    contextBuilder += "Current medications: ";
    const medNames = userMedications.map(med => `${med.name} ${med.dosage || ""}`);
    contextBuilder += medNames.join(", ") + "\n";
  }
  
  const aiResponse = await callAi(env,
    `Give safe, non-diagnostic guidance for these symptoms. Address every listed symptom, do not omit symptoms, ` +
    `do not infer a diagnosis or cause, and recommend urgent professional care when appropriate.\n${contextBuilder}`);
  const analysis = await aiResponse.text();
  
  response.message = analysis;
  conversationState.completed = true;
  response.conversationState = conversationState;
  
  return response;
}

async function processSideEffectIntent(
  env: Env,
  message: string,
  conversationId: string,
  conversationState: any,
  userMedications: any[],
  history: Array<{ role: string; content: string }> = [],
  user?: any
): Promise<any> {
  const response: any = {
    intent: "SIDE_EFFECT",
    conversationId
  };

  const currentQuestion = conversationState.currentQuestion;
  const referencedMed = conversationState.lastMedicineName || extractMedicineName(message, userMedications, conversationState, history);
  if (referencedMed && referencedMed !== MEDICINE_REFERENCE_MARKER) {
    conversationState.lastMedicineName = referencedMed;
    response.medicineName = referencedMed;
  }
  
  if (!currentQuestion && userMedications.length > 0 && !referencedMed) {
    conversationState.currentQuestion = "which-medicine";
    
    response.messageType = "QUESTION";
    response.message = "Which medicine do you think might be causing this?";
    response.questionType = "SINGLE_SELECT";
    
    const questions = userMedications.map(med => 
      createOption(med.id?.toString() || "unknown", `${med.name} (${med.dosage || "N/A"})`, "")
    );
    questions.push(createOption("not-sure", "I'm not sure which one", ""));
    questions.push(createOption("all", "It could be any of them", ""));
    
    response.questions = questions;
    response.conversationState = conversationState;
    return response;
  }
  
  // The user has indicated which medicine (or "not sure"/"any" or follow-up).
  let sideEffectContext = `User's side-effect concern: ${message}\n`;
  if (referencedMed && referencedMed !== MEDICINE_REFERENCE_MARKER) {
    sideEffectContext += `Referenced medicine/supplement: ${referencedMed}\n`;
  }
  if (userMedications.length > 0) {
    const medNames = userMedications.map(med => `${med.name} ${med.dosage || ""}`.trim());
    sideEffectContext += `Current medications: ${medNames.join(", ")}\n`;
  }
  const sideEffectPrompt =
    `A patient is concerned about a possible medication side effect. ${sideEffectContext}` +
    `Give a concise (2-4 sentences), non-diagnostic answer about whether this is a commonly reported side effect ` +
    `and what to watch for. Do not diagnose, prescribe, or provide unsupported dosage instructions. Advise consulting their pharmacist or healthcare provider, ` +
    `and to seek urgent medical care if symptoms are severe or worsening.`;
  const sideEffectMessages = buildConversationContext({
    user,
    userMedications,
    activeTopic: referencedMed || conversationState.lastMedicineName,
    history,
    summary: conversationState?.summary,
    currentMessage: message,
    intentInstruction: sideEffectPrompt
  });
  const sideEffectResp = await callAiChat(env, sideEffectMessages);
  const sideEffectAnalysis = await sideEffectResp.text();
  
  response.messageType = "RESPONSE";
  response.message = sideEffectAnalysis;
  conversationState.completed = true;
  response.conversationState = conversationState;
  
  return response;
}

async function processInteractionIntent(
  env: Env,
  message: string,
  conversationId: string,
  conversationState: any,
  userMedications: any[],
  history: Array<{ role: string; content: string }> = [],
  user?: any
): Promise<any> {
  const response: any = {
    intent: "INTERACTION",
    conversationId,
    messageType: "RESPONSE"
  };

  const referencedMed = conversationState.lastMedicineName || extractMedicineName(message, userMedications, conversationState, history);
  if (referencedMed && referencedMed !== MEDICINE_REFERENCE_MARKER) {
    response.medicineName = referencedMed;
    conversationState.lastMedicineName = referencedMed;
  }

  let interactionContext = `User's interaction question: ${message}\n`;
  if (referencedMed && referencedMed !== MEDICINE_REFERENCE_MARKER) {
    interactionContext += `Referenced medicine/supplement: ${referencedMed}\n`;
  }
  if (userMedications.length > 0) {
    const medNames = userMedications.map(med => `${med.name} ${med.dosage || ""}`.trim());
    interactionContext += `Current medications: ${medNames.join(", ")}\n`;
  }
  const interactionPrompt =
    `A patient is asking about a possible medication interaction. ${interactionContext}` +
    `Give a concise (2-4 sentences), non-diagnostic answer about general interaction considerations. ` +
    `Do not diagnose or prescribe. Recommend confirming with their pharmacist or healthcare provider, ` +
    `who can check their full medication list against reliable interaction databases.`;
  const interactionMessages = buildConversationContext({
    user,
    userMedications,
    activeTopic: referencedMed || conversationState.lastMedicineName,
    history,
    summary: conversationState?.summary,
    currentMessage: message,
    intentInstruction: interactionPrompt
  });
  const interactionResp = await callAiChat(env, interactionMessages);
  const analysis = await interactionResp.text();
  
  response.message = analysis;
  conversationState.completed = true;
  response.conversationState = conversationState;
  
  return response;
}

async function processScheduleIntent(
  env: Env,
  message: string,
  conversationId: string,
  conversationState: any,
  userMedications: any[],
  history: Array<{ role: string; content: string }> = []
): Promise<any> {
  const response: any = {
    intent: "SCHEDULE",
    conversationId,
    messageType: "RESPONSE"
  };

  const referencedMed = conversationState.lastMedicineName || extractMedicineName(message, userMedications, conversationState, history);
  if (referencedMed && referencedMed !== MEDICINE_REFERENCE_MARKER) {
    response.medicineName = referencedMed;
  }

  // Clearly distinguish personal scheduled medications from general medicine queries
  const isMedSpecific = referencedMed && referencedMed !== MEDICINE_REFERENCE_MARKER;
  const isMedInUserList = isMedSpecific && userMedications.some(m => m.name && m.name.toLowerCase() === referencedMed.toLowerCase());

  if (isMedSpecific && !isMedInUserList) {
    let msg = `"${referencedMed}" is not in your scheduled medications in DoseBuddy.`;
    if (userMedications.length > 0) {
      msg += ` Your current DoseBuddy medications are: ${userMedications.map(m => m.name).join(", ")}.`;
    }
    msg += ` You can add it anytime from the 'Add Medicine' section. For timing and administration guidance, please refer to the packaging or consult your pharmacist or healthcare provider.`;
    response.message = msg;
    conversationState.completed = true;
    response.conversationState = conversationState;
    return response;
  }

  if (userMedications.length === 0) {
    response.message = "You don't have any medicines scheduled in DoseBuddy yet. " +
      "You can add them using the 'Add Medicine' section to get personalized scheduling help.";
  } else {
    let scheduleInfo = "Here are your current medications in DoseBuddy:\n\n";
    
    for (const med of userMedications) {
      scheduleInfo += `• **${med.name}** (${med.dosage || "N/A"})\n`;
      if (med.times && Array.isArray(med.times)) {
        const timesList = med.times.map((t: any) => t.timeOfDay).filter(Boolean);
        if (timesList.length > 0) {
          scheduleInfo += `  Times: ${timesList.join(", ")}\n`;
        }
      }
      if (med.instructions) {
        scheduleInfo += `  Instructions: ${med.instructions}\n`;
      }
      scheduleInfo += "\n";
    }
    
    scheduleInfo += "For questions about missed doses or timing changes, please consult your healthcare provider.";
    response.message = scheduleInfo;
  }
  
  conversationState.completed = true;
  response.conversationState = conversationState;
  return response;
}

async function processPrescriptionIntent(
  env: Env,
  message: string,
  conversationId: string,
  conversationState: any,
  userMedications: any[] = [],
  history: Array<{ role: string; content: string }> = [],
  user?: any
): Promise<any> {
  const response: any = {
    intent: "PRESCRIPTION",
    conversationId,
    messageType: "RESPONSE"
  };

  const prescriptionPrompt =
    `A patient has a prescription-related question: ${message}\n` +
    `Give a concise (2-4 sentences), non-diagnostic answer. Do not diagnose or prescribe. ` +
    `Advise them to follow the instructions from their prescribing healthcare provider and pharmacist, ` +
    `and to contact them for clarification on dosage or administration.`;
  const prescriptionMessages = buildConversationContext({
    user,
    userMedications,
    activeTopic: conversationState.lastMedicineName,
    history,
    summary: conversationState?.summary,
    currentMessage: message,
    intentInstruction: prescriptionPrompt
  });
  const prescriptionResp = await callAiChat(env, prescriptionMessages);
  const analysis = await prescriptionResp.text();
  
  response.message = analysis;
  conversationState.completed = true;
  response.conversationState = conversationState;
  
  return response;
}

async function processGeneralHealthIntent(
  env: Env,
  message: string,
  conversationId: string,
  conversationState: any,
  userMedications: any[] = [],
  history: Array<{ role: string; content: string }> = [],
  user?: any
): Promise<any> {
  const response: any = {
    intent: "GENERAL",
    conversationId,
    messageType: "RESPONSE"
  };

  const generalPrompt =
    `You are DoseBuddy's health assistant. A user sent this message: ${message}\n` +
    `Give a concise (2-4 sentences), helpful, non-diagnostic answer. Do not diagnose or prescribe. ` +
    `If the question is outside medicine information, symptoms, or medication management, briefly guide them ` +
    `and recommend consulting a qualified healthcare professional for personal medical advice.`;
  const generalMessages = buildConversationContext({
    user,
    userMedications,
    activeTopic: conversationState.lastMedicineName,
    history,
    summary: conversationState?.summary,
    currentMessage: message,
    intentInstruction: generalPrompt
  });
  const generalResp = await callAiChat(env, generalMessages);
  const analysis = await generalResp.text();
  
  response.message = analysis;
  conversationState.completed = true;
  response.conversationState = conversationState;
  
  return response;
}

async function processUnifiedChat(
  env: Env,
  message: string,
  conversationId: string,
  conversationState: any,
  user: any,
  userMedications: any[],
  isOptionSelection: boolean = false,
  history: Array<{ role: string; content: string }> = []
): Promise<any> {
  // Initialize conversation state if not provided
  if (!conversationState || typeof conversationState !== "object") {
    conversationState = {};
  }
  
  // Safety check for urgent symptoms
  if (containsUrgentSymptoms(message)) {
    return createUrgentWarningResponse(message, conversationId, conversationState);
  }
  
  // Re-classify every fresh typed message so a stale currentIntent (from a
  // prior turn or quick-action) never routes a new message to the wrong
  // handler. We only keep the stored intent when the user is answering a
  // question that is already in flight (an option selection, or a same-intent
  // follow-up such as "Since yesterday" while a symptom question is open).
  const previousIntent = conversationState.currentIntent;
  const detected = detectIntent(message, userMedications, conversationState);
  // A follow-up continues the question in flight when it is an option
  // selection, when it classifies as the same intent, or when it carries no
  // recognizable new intent on its own (e.g. "Since yesterday" -> GENERAL).
  // A bare GENERAL message must not hijack an active flow; only a concrete new
  // intent (a symptom report, a medicine query, etc.) breaks out of it.
  const factualSymptomAnswer = conversationState.currentIntent === "SYMPTOM_CHECK" &&
    conversationState.currentQuestion && extractFactsFromMessage(message, userMedications);
  const midFlowContinuation = Boolean(conversationState.currentQuestion) &&
    (isOptionSelection || detected === previousIntent || detected === "GENERAL" ||
     Boolean(factualSymptomAnswer && (factualSymptomAnswer.severity || factualSymptomAnswer.durationParsed || factualSymptomAnswer.symptoms?.length)));

  let currentIntent: string;
  if (midFlowContinuation) {
    // Keep answering the question already in progress.
    currentIntent = previousIntent;
  } else {
    currentIntent = detected;
    // This is a fresh, re-classified message (not a mid-flow continuation), so
    // reset the per-flow transient state before dispatching. This guarantees a
    // brand-new message after a "completed" turn (SIDE_EFFECT, SCHEDULE,
    // INTERACTION, etc.) is handled fresh and never dead-ends on the same canned
    // reply. We clear the in-flight question and completion flag for every intent
    // switch; symptom-specific context is additionally cleared when the new intent
    // is NOT SYMPTOM_CHECK so symptom follow-ups ("Since yesterday") still work.
    delete conversationState.currentQuestion;
    delete conversationState.completed;
    if (currentIntent !== "SYMPTOM_CHECK") {
      delete conversationState.reportedSymptom;
      delete conversationState.severity;
      delete conversationState.duration;
      delete conversationState.medicationTiming;
      delete conversationState.extractedFacts;
    }
    conversationState.currentIntent = currentIntent;
  }
  
  // Rolling summary of older conversation turns when conversation gets long
  if (Array.isArray(history) && history.length >= 8 && !conversationState.summary) {
    const topics: string[] = [];
    if (conversationState.lastMedicineName) topics.push(`Medicine: ${conversationState.lastMedicineName}`);
    if (conversationState.reportedSymptom) topics.push(`Symptom: ${conversationState.reportedSymptom}`);
    conversationState.summary = topics.length > 0
      ? `Prior discussion covered: ${topics.join(", ")}.`
      : "User asked questions about health and medications.";
  }

  // Process based on intent
  switch (currentIntent) {
    case "MEDICINE_INFO":
      return await processMedicineInfoIntent(env, message, conversationId, conversationState, userMedications, history, user);
      
    case "SYMPTOM_CHECK":
      return await processSymptomCheckIntent(env, message, conversationId, conversationState, userMedications);
      
    case "SIDE_EFFECT":
      return await processSideEffectIntent(env, message, conversationId, conversationState, userMedications, history, user);
      
    case "INTERACTION":
      return await processInteractionIntent(env, message, conversationId, conversationState, userMedications, history, user);
      
    case "SCHEDULE":
      return await processScheduleIntent(env, message, conversationId, conversationState, userMedications, history);
      
    case "PRESCRIPTION":
      return await processPrescriptionIntent(env, message, conversationId, conversationState, userMedications, history, user);
      
    default:
      return await processGeneralHealthIntent(env, message, conversationId, conversationState, userMedications, history, user);
  }
}

interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

interface CallAiChatOptions {
  temperature?: number;
}

function buildConversationContext(params: {
  systemPrompt?: string;
  user?: any;
  userMedications?: any[];
  activeTopic?: string | null;
  history?: Array<{ role: string; content: string }>;
  summary?: string | null;
  currentMessage: string;
  intentInstruction?: string;
}): ChatMessage[] {
  const {
    systemPrompt,
    user,
    userMedications = [],
    activeTopic,
    history = [],
    summary,
    currentMessage,
    intentInstruction
  } = params;

  let systemText = systemPrompt || (
    "You are DoseBuddy's AI Health Assistant, a helpful, empathetic, and knowledgeable health companion.\n" +
    "Guidelines:\n" +
    "- Provide clear, concise (2-4 sentences or structured bullets), educational information.\n" +
    "- Maintain conversational context across multi-turn dialogue. Resolve references ('it', 'those tablets', 'its side effects') using the current active topic.\n" +
    "- Clearly distinguish between general medicine information and medications saved in the user's personal DoseBuddy schedule.\n" +
    "- Non-diagnostic: Do not diagnose conditions, prescribe prescription dosages, or guarantee clinical outcomes.\n" +
    "- Remind users to consult their healthcare provider or pharmacist for medical advice.\n" +
    "- If urgent or severe emergency symptoms are reported, advise immediate emergency care."
  );

  let contextBlock = "\n\n[PATIENT CONTEXT]";
  if (user?.name) {
    contextBlock += `\nUser: ${user.name}`;
  }
  if (userMedications.length > 0) {
    const medList = userMedications.map(m => `• ${m.name} (${m.dosage || 'dosage not specified'})`).join("\n");
    contextBlock += `\nSaved Medications in DoseBuddy:\n${medList}`;
  } else {
    contextBlock += `\nSaved Medications in DoseBuddy: None on file.`;
  }
  if (activeTopic) {
    contextBlock += `\nActive Focus / Medicine Topic: "${activeTopic}"`;
  }
  if (summary) {
    contextBlock += `\nPrior Conversation Summary: ${summary}`;
  }
  systemText += contextBlock;

  if (intentInstruction) {
    systemText += `\n\n[TASK INSTRUCTION]\n${intentInstruction}`;
  }

  const messages: ChatMessage[] = [
    { role: "system", content: systemText }
  ];

  const verbatimTurns = history.slice(-8);
  for (const turn of verbatimTurns) {
    if (turn && (turn.role === "user" || turn.role === "assistant") && turn.content) {
      messages.push({
        role: turn.role,
        content: turn.content
      });
    }
  }

  messages.push({
    role: "user",
    content: currentMessage
  });

  return messages;
}

async function callAiChat(env: Env, messages: ChatMessage[], options?: CallAiChatOptions): Promise<Response> {
  if (!Array.isArray(messages) || messages.length === 0) {
    return plain("Please provide a valid question or message.");
  }

  const hasGemini = Boolean(env.GEMINI_API_KEY);
  const hasGroq = Boolean(env.GROQ_API_KEY);

  if (!hasGemini && !hasGroq) {
    console.error("No AI provider API keys configured");
    return plain("AI health assistant is temporarily unavailable due to configuration issues. Please consult your physician or pharmacist.");
  }

  const temperature = options?.temperature ?? 0.2;

  // 1. Try Gemini
  if (hasGemini) {
    const models = [
      env.GEMINI_MODEL || "gemini-2.5-flash",
      "gemini-2.5-flash-lite"
    ];

    const systemParts: string[] = [];
    const contents: Array<{ role: "user" | "model"; parts: [{ text: string }] }> = [];

    for (const msg of messages) {
      if (msg.role === "system") {
        if (msg.content.trim()) systemParts.push(msg.content.trim());
      } else {
        const geminiRole = msg.role === "assistant" ? "model" : "user";
        const text = msg.content.trim();
        if (!text) continue;

        if (contents.length > 0 && contents[contents.length - 1].role === geminiRole) {
          contents[contents.length - 1].parts[0].text += `\n\n${text}`;
        } else {
          contents.push({ role: geminiRole, parts: [{ text }] });
        }
      }
    }

    if (contents.length > 0 && contents[0].role === "model") {
      contents.unshift({ role: "user", parts: [{ text: "Hello" }] });
    }
    if (contents.length === 0) {
      contents.push({ role: "user", parts: [{ text: systemParts.join("\n\n") || "Hello" }] });
    }
    if (systemParts.length > 0 && contents.length > 0 && contents[0].role === "user") {
      contents[0].parts[0].text = systemParts.join("\n\n") + "\n\n" + contents[0].parts[0].text;
    }

    const payload: any = {
      contents,
      generationConfig: { temperature }
    };
    if (systemParts.length > 0) {
      payload.system_instruction = {
        parts: [{ text: systemParts.join("\n\n") }]
      };
    }

    for (const model of models) {
      try {
        console.log(`Attempting Gemini request with model: ${model}`);
        const resp = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${env.GEMINI_API_KEY}`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(payload),
            signal: AbortSignal.timeout(20000)
          }
        );

        if (resp.ok) {
          const data = await resp.json<any>();
          const text = data.candidates?.[0]?.content?.parts?.[0]?.text;
          if (text && text.trim()) {
            console.log(`Gemini ${model} success`);
            return plain(text.trim());
          } else {
            console.warn(`Gemini ${model} returned an empty response`);
          }
        } else {
          console.error(`Gemini ${model} HTTP ${resp.status}`);
        }
      } catch (err) {
        console.error(`Gemini model ${model} request failed`, err instanceof Error ? err.name : "unknown");
      }
    }
  }

  // 2. Try Groq
  if (hasGroq) {
    const models = [
      env.GROQ_MODEL || "llama-3.3-70b-versatile",
      "llama-3.1-8b-instant",
      "openai/gpt-oss-20b"
    ];

    const groqMessages = messages.map(m => ({
      role: m.role,
      content: m.content
    }));

    for (const model of models) {
      try {
        console.log(`Attempting Groq request with model: ${model}`);
        const resp = await fetch("https://api.groq.com/openai/v1/chat/completions", {
          method: "POST",
          headers: {
            authorization: `Bearer ${env.GROQ_API_KEY}`,
            "content-type": "application/json"
          },
          body: JSON.stringify({
            model,
            messages: groqMessages,
            temperature
          }),
          signal: AbortSignal.timeout(20000)
        });

        if (resp.ok) {
          const data = await resp.json<any>();
          const text = data.choices?.[0]?.message?.content;
          if (text && text.trim()) {
            console.log(`Groq ${model} success`);
            return plain(text.trim());
          } else {
            console.warn(`Groq ${model} returned an empty response`);
          }
        } else {
          console.error(`Groq ${model} HTTP ${resp.status}`);
        }
      } catch (err) {
        console.error(`Groq model ${model} request failed`, err instanceof Error ? err.name : "unknown");
      }
    }
  }

  console.warn("All AI providers failed");

  const lastUserMsg = [...messages].reverse().find(m => m.role === "user")?.content || "";
  if (lastUserMsg.includes("health insights") || lastUserMsg.includes("Patient data") || lastUserMsg.includes("JSON array")) {
    const fallbackArray = [
      { title: "Medication Adherence", message: "Keep taking your scheduled doses consistently for optimal health outcomes.", type: "info", icon: "💊" },
      { title: "Stay Consistent", message: "Maintaining a daily routine helps establish strong adherence habits.", type: "success", icon: "⭐" },
      { title: "Health Tracking", message: "Regularly logging your vitals and BMI provides valuable long-term health trends.", type: "info", icon: "📊" },
      { title: "Consult Healthcare Provider", message: "Always discuss medication adjustments with your physician or pharmacist.", type: "warning", icon: "🩺" }
    ];
    return plain(JSON.stringify(fallbackArray));
  }

  throw new Error("AI service temporarily unavailable. Please try again later.");
}

async function callAi(env: Env, prompt: string): Promise<Response> {
  return await callAiChat(env, [{ role: "user", content: prompt }]);
}

const worker = {
  // Exposed for unit tests (§11). The module-scope pure function is the single
  // source of truth; this is only a reference to it.
  explainFailure,

  async fetch(request: Request, env: Env): Promise<Response> {
    const startTime = Date.now();
    const url = new URL(request.url);
    const path = url.pathname;
    
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });

    try {
      if (path === "/" && request.method === "GET") return json({ message: "DoseBuddy API is running" });
      if (path === "/api/health" && request.method === "GET") return json({ status: "UP", service: "DoseBuddy API" });

      // ── Authentication ──────────────────────────────────────────────────
      if (path === "/api/auth/config" && request.method === "GET") {
        return json({ googleClientId: env.GOOGLE_CLIENT_ID || null });
      }

      if ((path === "/api/auth/registration/start" || path === "/api/auth/forgot-password" || path === "/api/auth/resend-otp") && request.method === "POST") {
        const { body: b, error } = await requestBody(request);
        if (error) return json({ message: "Invalid request" }, 400);
        const email = normalizedEmail(b.email);
        if (!email) return json({ message: "Enter a valid email address" }, 400);
        if (selectedEmailProvider(env) === "gmail" && /[^\x00-\x7f]/.test(email))
          return json({ message: "Gmail email verification supports ASCII email addresses only" }, 400);
        if (!env.OTP_HMAC_SECRET || (!emailProviderReady(env) && !env.TEST_EMAIL_SENDER)) {
          console.error("[Auth OTP]", JSON.stringify({ provider: selectedEmailProvider(env) ?? "invalid", purpose: path === "/api/auth/forgot-password" ? "RESET" : "REGISTER", phase: "configuration", category: "unavailable" }));
          return json({ message: "Email verification is temporarily unavailable" }, 503);
        }
        const purpose = path === "/api/auth/forgot-password" ? "RESET" : "REGISTER";
        const requestId = crypto.randomUUID();
        const db = await getDbConnection(env);
        try {
          const [users] = await query<User[]>(db, "SELECT id,language_code FROM users WHERE email=? LIMIT 1", [email]);
          // An unknown reset address remains indistinguishable from a valid one.
          const ip = request.headers.get("cf-connecting-ip") || "unknown";
          if (purpose === "RESET" && !users.length) {
            await recordOtpProbe(db, env, email, ip);
            return json({ message: "Request received. If no code arrives, please try again later." });
          }
          if (purpose === "REGISTER" && users.length) {
            await recordOtpProbe(db, env, email, ip);
            return json({ message: "Email already registered. Sign in or use Forgot password." }, 409);
          }
          const result = await issueOtp(db, env, email, purpose, ip, requestId,
            purpose === "RESET" ? users[0]?.language_code : b.language);
          if (result.limited) return json({ message: "Please wait before requesting another code." }, 429);
          return json({ message: "Request received. If no code arrives, please try again later." });
        } catch (err) {
          console.error("[Auth] OTP request failed", { requestId, provider: selectedEmailProvider(env) ?? "invalid" });
          if (err instanceof MailDeliveryError && err.category === "uncertain")
            return json({ message: "Delivery could not be confirmed. If a code arrives, enter it; otherwise wait before requesting another." });
          return json({ message: "Email verification is temporarily unavailable. Please try again later." }, 503);
        } finally { await db.end(); }
      }

      if (path === "/api/auth/verify-email" && request.method === "POST") {
        const { body: b, error } = await requestBody(request);
        const email = normalizedEmail(b.email), otp = String(b.otp ?? "");
        if (error || !email || !/^\d{6}$/.test(otp)) return json({ message: "Invalid verification request" }, 400);
        const db = await getDbConnection(env);
        try {
          await db.beginTransaction();
          const valid = await consumeOtp(db, env, email, "REGISTER", otp);
          if (!valid) { await db.commit(); return json({ message: "Invalid or expired code" }, 400); }
          const registrationTicket = await createRegistrationTicket(db, env, email);
          await db.commit();
          return json({ registrationTicket });
        } catch (err) { await db.rollback(); throw err; }
        finally { await db.end(); }
      }

      if (path === "/api/auth/reset-password" && request.method === "POST") {
        const { body: b, error } = await requestBody(request);
        const email = normalizedEmail(b.email), otp = String(b.otp ?? ""), password = String(b.newPassword ?? "");
        if (error || !email || !/^\d{6}$/.test(otp) || password.length < 8 || password.length > 128)
          return json({ message: "Invalid reset request" }, 400);
        const hash = await bcrypt.hash(password, 10);
        const db = await getDbConnection(env);
        try {
          await db.beginTransaction();
          const valid = await consumeOtp(db, env, email, "RESET", otp);
          if (!valid) { await db.commit(); return json({ message: "Invalid or expired code" }, 400); }
          const [result] = await query<Json>(db, "UPDATE users SET password_hash=?,auth_version=auth_version+1,email_verified_at=COALESCE(email_verified_at,UTC_TIMESTAMP(3)),updated_at=UTC_TIMESTAMP(3) WHERE email=?", [hash, email]);
          if (result.affectedRows !== 1) { await db.rollback(); return json({ message: "Invalid or expired code" }, 400); }
          await db.commit();
          return json({ message: "Password reset. Please sign in again." });
        } catch (err) { await db.rollback(); throw err; }
        finally { await db.end(); }
      }

      if (path === "/api/auth/google" && request.method === "POST") {
        const { body: b, error } = await requestBody(request);
        if (error || typeof b.credential !== "string") return json({ message: "Invalid Google credential" }, 400);
        if ((!env.GOOGLE_CLIENT_ID && !env.TEST_GOOGLE_VERIFIER) || !env.JWT_SECRET)
          return json({ message: "Google sign-in is temporarily unavailable" }, 503);
        let identity;
        try { identity = await verifyGoogle(env, b.credential); }
        catch { return json({ message: "Google sign-in could not be verified" }, 401); }
        const requestId = crypto.randomUUID();
        let stage = "identity_lookup";
        const db = await getDbConnection(env);
        try {
          await db.beginTransaction();
          const [links] = await query<Json[]>(db, "SELECT user_id FROM auth_external_identities WHERE provider='GOOGLE' AND provider_subject=? FOR UPDATE", [identity.sub]);
          if (links.length) {
            stage = "identity_update";
            await query(db, "UPDATE auth_external_identities SET provider_email=? WHERE provider='GOOGLE' AND provider_subject=?", [identity.email, identity.sub]);
            stage = "user_lookup";
            const user = await getUser(db, Number(links[0].user_id));
            if (!user) { await db.commit(); return json({ message: "Account unavailable" }, 401); }
            stage = "token_issue";
            const session = await loginBody(env, user);
            await db.commit();
            return json(session);
          }
          stage = "user_lookup";
          const [existing] = await query<User[]>(db, "SELECT id FROM users WHERE email=? LIMIT 1 FOR UPDATE", [identity.email]);
          if (existing.length) { await db.commit(); return json({ message: "An account already uses this email. Sign in with your password, then link Google in Profile Settings." }, 409); }
          // Never infer a new account's role from the Google identity. Existing
          // linked users return above and cannot change role through this route.
          if (b.completeRegistration !== true) {
            await db.commit();
            return json({ registrationRequired: true, email: identity.email, suggestedName: identity.name || "" }, 428);
          }
          const role = String(b.role || "").toUpperCase();
          const name = String(b.name || "").trim();
          const phone = String(b.phone || "").trim();
          const dob = String(b.dob || "").trim();
          const gender = String(b.gender || "").trim();
          const emergencyContact = String(b.emergencyContact || "").trim();
          if (!name || name.length > 100 || !["PATIENT", "CAREGIVER"].includes(role)) {
            await db.commit(); return json({ message: "Enter your name and choose Patient or Caregiver" }, 400);
          }
          const parsedDob = dob ? new Date(`${dob}T00:00:00Z`) : null;
          if (phone.length > 255 || emergencyContact.length > 255 ||
              (dob && (!/^\d{4}-\d{2}-\d{2}$/.test(dob) || !parsedDob || Number.isNaN(parsedDob.getTime()) ||
                parsedDob.toISOString().slice(0, 10) !== dob)) ||
              (gender && !["Male", "Female", "Other", "Prefer not to say"].includes(gender))) {
            await db.commit(); return json({ message: "Review the optional profile details" }, 400);
          }
          if (b.acceptedTerms !== true) { await db.commit(); return json({ message: "Accept the Terms & Conditions before creating an account" }, 400); }
          const unavailablePassword = await bcrypt.hash(crypto.randomUUID() + crypto.randomUUID(), 10);
          const signupZone = canonicalTimeZone(b.timeZone) ?? "UTC";
          const signupLanguage = accountLanguage(b.language);
          stage = "user_create";
          const [created] = await query<Json>(db, `INSERT INTO users
            (name,email,password_hash,role,patient_email,phone,dob,gender,emergency_contact,accepted_terms,time_zone,accepted_terms_timestamp,email_verified_at,created_at,updated_at)
            VALUES (?,?,?,?,NULL,?,?,?,?,1,?,UTC_TIMESTAMP(3),UTC_TIMESTAMP(3),UTC_TIMESTAMP(3),UTC_TIMESTAMP(3))`,
            [name, identity.email, unavailablePassword, role, phone || null, dob || null, gender || null, emergencyContact || null, signupZone]);
          if (signupLanguage !== "en") {
            try {
              await query(db, "UPDATE users SET language_code=? WHERE id=?", [signupLanguage, created.insertId]);
            } catch (languageError) {
              if (!columnMissing(languageError, "language_code")) throw languageError;
            }
          }
          stage = "identity_create";
          await query(db, "INSERT INTO auth_external_identities(user_id,provider,provider_subject,provider_email) VALUES (?,'GOOGLE',?,?)", [created.insertId, identity.sub, identity.email]);
          const user = await getUser(db, Number(created.insertId));
          stage = "token_issue";
          const session = await loginBody(env, user!);
          await db.commit();
          return json(session);
        } catch (err) {
          try { await db.rollback(); } catch { /* Preserve the original failure. */ }
          if ((err as Json).code === "ER_DUP_ENTRY") return json({ message: "This account or Google identity is already registered. Please try signing in." }, 409);
          const schemaUnavailable = optionalTableMissing(err, "auth_external_identities") ||
            columnMissing(err, "email_verified_at") || columnMissing(err, "auth_version");
          const mysqlCode = (err as Json)?.code;
          console.error("[Auth] Google sign-in failed", JSON.stringify({
            requestId, provider: "google", endpoint: "/api/auth/google", stage,
            category: schemaUnavailable ? "schema_unavailable" : "unexpected",
            mysqlCode: typeof mysqlCode === "string" && /^ER_[A-Z0-9_]+$/.test(mysqlCode) ? mysqlCode : undefined
          }));
          if (schemaUnavailable) {
            const response = json({ message: "Google sign-in is temporarily unavailable" }, 503);
            response.headers.set("x-request-id", requestId);
            return response;
          }
          const response = json({ message: "Internal server error" }, 500);
          response.headers.set("x-request-id", requestId);
          return response;
        } finally { await db.end(); }
      }

      if (path === "/api/auth/signup" && request.method === "POST") {
        const { body: b, error: parseError } = await requestBody(request);
        if (parseError) return json({ message: "Invalid JSON in request body" }, 400);

        const email = String(b.email ?? "").trim().toLowerCase(),
          password = String(b.password ?? ""),
          name = String(b.name ?? "").trim(),
          role = String(b.role || "PATIENT").toUpperCase(),
          // Caregiver access is granted only through a patient-approved invite.
          // The legacy patient_email column is retained for compatibility but is
          // never populated from signup input or used for authorization.
          patientEmail = null,
          acceptedTerms = b.acceptedTerms === true,
          // Default a non-null time zone so no user is left NULL; honor the signup body's zone if valid.
          signupZone = canonicalTimeZone(b.timeZone) ?? "UTC";
        const signupLanguage = accountLanguage(b.language);

        if (!normalizedEmail(email) || !password || !name) return json({ message: "Name, email and password are required" }, 400);
        if (name.length > 100 || !["PATIENT", "CAREGIVER"].includes(role)) return json({ message: "Invalid account details" }, 400);
        if (!acceptedTerms) return json({ message: "You must accept the Terms & Conditions to create an account" }, 400);
        if (password.length < 8 || password.length > 128) return json({ message: "Password must be 8–128 characters" }, 400);

        const passwordHash = await bcrypt.hash(password, 10);
        let db: any = null;
        let phase = "connect";

        try {
          db = await getDbConnection(env);
          await db.beginTransaction();

          const validTicket = typeof b.registrationTicket === "string" && await validRegistrationTicket(db, env, email, b.registrationTicket);
          if (!validTicket) { await db.rollback(); return json({ message: "Verify your email before creating an account" }, 403); }

          phase = "check_existing_email";
          const [existing] = await query<User[]>(db, "SELECT id FROM users WHERE email=? LIMIT 1", [email]);
          if (existing.length) { await db.rollback(); return json({ message: "Email already in use" }, 409); }

          phase = "insert_user";
          const [result] = await query<{ insertId: number }>(
            db,
            "INSERT INTO users (name,email,password_hash,role,patient_email,phone,dob,gender,emergency_contact,accepted_terms,time_zone,accepted_terms_timestamp,email_verified_at,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,UTC_TIMESTAMP(3),UTC_TIMESTAMP(3),UTC_TIMESTAMP(3),UTC_TIMESTAMP(3))",
            [name, email, passwordHash, role, patientEmail, b.phone || null, b.dob || null, b.gender || null, b.emergencyContact || null, acceptedTerms, signupZone]
          );

          if (signupLanguage !== "en") {
            try {
              await query(db, "UPDATE users SET language_code=? WHERE id=?", [signupLanguage, result.insertId]);
            } catch (languageError) {
              if (!columnMissing(languageError, "language_code")) throw languageError;
            }
          }

          phase = "fetch_created_user";
          const [users] = await query<User[]>(db, "SELECT * FROM users WHERE id=? LIMIT 1", [result.insertId]);
          if (!users[0]) throw new Error("Created user record not found");

          await db.commit();
          return json(await loginBody(env, users[0]));
        } catch (error) {
          if (db) try { await db.rollback(); } catch {}
          logSignupFailure(phase, error);
          if ((error as Json).code === "ER_DUP_ENTRY") return json({ message: "Email already in use" }, 409);
          throw error;
        } finally {
          if (db) {
            try {
              await db.end();
            } catch (closeErr) {
              console.error("Failed to close DB connection:", closeErr);
            }
          }
        }
      }

      if (path === "/api/auth/login" && request.method === "POST") {
        const { body: b, error: parseError } = await requestBody(request);
        if (parseError) return json({ message: "Invalid JSON in request body" }, 400);

        const email = String(b.email ?? "").trim().toLowerCase(),
          password = String(b.password ?? "");
        if (!email || !password) return json({ message: "Email and password are required" }, 400);
        let db: any = null;
        try {
          db = await getDbConnection(env);
          const [rows] = await query<User[]>(db, "SELECT * FROM users WHERE email=? LIMIT 1", [email]);
        const user = rows[0];
        if (!user) return json({ message: "Invalid email or password" }, 401);
        const match = user.password_hash.startsWith("$2")
          ? await bcrypt.compare(password, user.password_hash)
          : password === user.password_hash;
        if (!match) return json({ message: "Invalid email or password" }, 401);
          if (!user.password_hash.startsWith("$2")) {
            user.password_hash = await bcrypt.hash(password, 10);
            await query(db, "UPDATE users SET password_hash=?,updated_at=NOW() WHERE id=?", [user.password_hash, user.id]);
          }
          return json(await loginBody(env, user));
        } finally {
          if (db) {
            try {
              await db.end();
            } catch (closeErr) {
              console.error("Failed to close DB connection:", closeErr);
            }
          }
        }
      }

      if (path === "/api/auth/refresh" && request.method === "POST") {
        const { body: b, error: parseError } = await requestBody(request);
        if (parseError) return json({ message: "Invalid JSON in request body" }, 400);

        const c = await claims(env, String(b.refreshToken ?? ""));
        if (!c || c.type !== "refresh") return json({ message: "Invalid or expired refresh token" }, 401);
        const user = await getUser(env, c.userId);
        return tokenMatchesUser(c, user) ? json(await loginBody(env, user, c.sessionStartedAt ?? c.iat)) : json({ message: "Invalid or expired refresh token" }, 401);
      }

      // ── Protected Route Guard ───────────────────────────────────────────
      const actor = await userFor(request, env);
      if (!actor) return json({ message: "Unauthorized" }, 401);

      if (path === "/api/auth/logout" && request.method === "POST") {
        await query(env, "UPDATE users SET auth_version=auth_version+1 WHERE id=?", [actor.id]);
        return json({ message: "Signed out from all devices" });
      }

      if (path === "/api/auth/identities" && request.method === "GET") {
        const [rows] = await query<Json[]>(env, "SELECT provider,created_at FROM auth_external_identities WHERE user_id=?", [actor.id]);
        return json({ providers: rows.map(row => row.provider), emailVerified: Boolean(actor.email_verified_at) });
      }

      if (path === "/api/auth/email/verification/start" && request.method === "POST") {
        if (actor.email_verified_at) return json({ message: "Email already verified" });
        if (selectedEmailProvider(env) === "gmail" && /[^\x00-\x7f]/.test(actor.email))
          return json({ message: "Gmail email verification supports ASCII email addresses only" }, 400);
        if (!env.OTP_HMAC_SECRET || (!emailProviderReady(env) && !env.TEST_EMAIL_SENDER))
          return json({ message: "Email verification is temporarily unavailable" }, 503);
        const db = await getDbConnection(env);
        try {
          await issueOtp(db, env, actor.email.toLowerCase(), "VERIFY", request.headers.get("cf-connecting-ip") || "unknown",
            crypto.randomUUID(), actor.language_code);
          return json({ message: "Check your email for a verification code." });
        } catch { return json({ message: "Verification is unavailable. Please try again later." }, 503); }
        finally { await db.end(); }
      }

      if (path === "/api/auth/email/verification/complete" && request.method === "POST") {
        const { body: b, error } = await requestBody(request);
        const otp = String(b.otp ?? "");
        if (error || !/^\d{6}$/.test(otp)) return json({ message: "Enter a valid six-digit code" }, 400);
        const db = await getDbConnection(env);
        try {
          await db.beginTransaction();
          const valid = await consumeOtp(db, env, actor.email.toLowerCase(), "VERIFY", otp);
          if (!valid) { await db.commit(); return json({ message: "Invalid or expired code" }, 400); }
          await query(db, "UPDATE users SET email_verified_at=COALESCE(email_verified_at,UTC_TIMESTAMP(3)) WHERE id=? AND email=?", [actor.id, actor.email]);
          await db.commit();
          return json({ emailVerified: true });
        } catch (err) { await db.rollback(); throw err; }
        finally { await db.end(); }
      }

      if (path === "/api/auth/google/link" && request.method === "POST") {
        const { body: b, error } = await requestBody(request);
        if (error || typeof b.credential !== "string" || typeof b.currentPassword !== "string") return json({ message: "Password and Google credential are required" }, 400);
        if (!env.GOOGLE_CLIENT_ID && !env.TEST_GOOGLE_VERIFIER) return json({ message: "Google linking is temporarily unavailable" }, 503);
        if (!actor.password_hash?.startsWith("$2") || !await bcrypt.compare(b.currentPassword, actor.password_hash))
          return json({ message: "Confirm your current password to link Google" }, 403);
        let identity;
        try { identity = await verifyGoogle(env, b.credential); }
        catch { return json({ message: "Google sign-in could not be verified" }, 401); }
        if (identity.email !== actor.email.toLowerCase()) return json({ message: "Choose the Google account with your DoseBuddy email address" }, 409);
        const db = await getDbConnection(env);
        try {
          await db.beginTransaction();
          const [other] = await query<Json[]>(db, "SELECT user_id FROM auth_external_identities WHERE provider='GOOGLE' AND provider_subject=? FOR UPDATE", [identity.sub]);
          if (other.length) {
            await db.commit();
            return other[0].user_id === actor.id ? json({ linked: true }) : json({ message: "This Google account is already linked" }, 409);
          }
          const [own] = await query<Json[]>(db, "SELECT id FROM auth_external_identities WHERE provider='GOOGLE' AND user_id=? FOR UPDATE", [actor.id]);
          if (own.length) { await db.commit(); return json({ message: "A Google account is already linked" }, 409); }
          await query(db, "INSERT INTO auth_external_identities(user_id,provider,provider_subject,provider_email) VALUES (?,'GOOGLE',?,?)", [actor.id, identity.sub, identity.email]);
          await db.commit();
          return json({ linked: true });
        } catch (err) {
          await db.rollback();
          if ((err as Json).code === "ER_DUP_ENTRY") return json({ message: "This Google account is already linked" }, 409);
          throw err;
        } finally { await db.end(); }
      }

      if (path.startsWith("/api/water/")) {
        if (actor.role?.toUpperCase() !== "PATIENT") return json({ message: "Water tracking is available to patients only" }, 403);
        const zone = canonicalTimeZone(actor.time_zone);
        if (!zone) return json({ message: "Set your account time zone before tracking water" }, 409);
        const localDate = waterLocalDate(new Date(), zone)!;
        try {
          if (path === "/api/water/today" && request.method === "GET")
            return json(await waterSnapshot(env, actor.id, localDate, zone));

          if (path === "/api/water/history" && request.method === "GET") {
            const days = Number(url.searchParams.get("days") ?? 7);
            if (!Number.isInteger(days) || days < 1 || days > 30) return json({ message: "Choose 1 to 30 days" }, 400);
            const [rows] = await query<Json[]>(env,
              `SELECT DATE_FORMAT(local_date,'%Y-%m-%d') AS localDate,SUM(amount_ml) AS totalMl,COUNT(*) AS entryCount
               FROM water_intake_entries WHERE user_id=? AND local_date BETWEEN DATE_SUB(?,INTERVAL ? DAY) AND ?
               GROUP BY local_date ORDER BY local_date DESC`, [actor.id, localDate, days - 1, localDate]);
            return json({ days: rows.map(row => ({ localDate: row.localDate, totalMl: Number(row.totalMl), entryCount: Number(row.entryCount) })) });
          }

          if (path === "/api/water/entries" && request.method === "POST") {
            const { body, error } = await requestBody(request);
            if (error) return json({ message: "Invalid request" }, 400);
            const amount = waterAmount(body.amountMl);
            if (!amount) return json({ message: "Enter a whole amount from 1 to 2000 ml" }, 400);
            if (typeof body.requestId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(body.requestId))
              return json({ message: "A valid request ID is required" }, 400);
            const now = new Date();
            const entryDate = waterLocalDate(now, zone)!;
            const [result] = await query<Json>(env,
              `INSERT IGNORE INTO water_intake_entries (user_id,amount_ml,logged_at,local_date,time_zone,request_id)
               VALUES (?,?,?,?,?,?)`,
              [actor.id, amount, mysqlUtcDateTime(now), entryDate, zone, body.requestId]);
            const [saved] = await query<Json[]>(env, "SELECT id,amount_ml FROM water_intake_entries WHERE request_id=? AND user_id=?", [body.requestId, actor.id]);
            if (!saved.length) throw new Error("Water entry could not be stored");
            if (Number(saved[0]?.amount_ml) !== amount) return json({ message: "This request ID was used for another amount" }, 409);
            return json({ entryId: Number(saved[0].id), duplicate: Number(result.affectedRows) !== 1,
              state: await waterSnapshot(env, actor.id, entryDate, zone) }, Number(result.affectedRows) === 1 ? 201 : 200);
          }

          const waterDelete = path.match(/^\/api\/water\/entries\/(\d+)$/);
          if (waterDelete && request.method === "DELETE") {
            const id = Number(waterDelete[1]);
            if (!Number.isSafeInteger(id) || id < 1) return json({ message: "Invalid entry" }, 400);
            const db = await getDbConnection(env);
            try {
              await db.beginTransaction();
              const [latest] = await query<Json[]>(db, "SELECT id FROM water_intake_entries WHERE user_id=? ORDER BY logged_at DESC,id DESC LIMIT 1 FOR UPDATE", [actor.id]);
              if (!latest.length) { await db.commit(); return json({ message: "No water entry to undo" }, 404); }
              if (Number(latest[0].id) !== id) { await db.commit(); return json({ message: "Only the latest entry can be undone" }, 409); }
              await query(db, "DELETE FROM water_intake_entries WHERE id=? AND user_id=?", [id, actor.id]);
              await db.commit();
            } catch (error) { await db.rollback(); throw error; }
            finally { await db.end(); }
            return json({ removed: true, state: await waterSnapshot(env, actor.id, waterLocalDate(new Date(), zone)!, zone) });
          }

          if (path === "/api/water/preferences" && request.method === "PUT") {
            const { body, error } = await requestBody(request);
            if (error) return json({ message: "Invalid request" }, 400);
            if (typeof body.clinicianLimit !== "boolean" || typeof body.remindersEnabled !== "boolean")
              return json({ message: "Invalid reminder setting" }, 400);
            const goal = waterGoal(body.dailyGoalMl, body.clinicianLimit);
            if (!goal) return json({ message: body.clinicianLimit ? "Enter a clinician limit from 50 to 6000 ml" : "Choose a goal from 250 to 6000 ml" }, 400);
            if (body.clinicianLimit && body.remindersEnabled) return json({ message: "Water reminders stay off with a clinician fluid limit" }, 400);
            const interval = body.intervalMinutes ?? WATER_DEFAULT_CADENCE_MINUTES;
            if (![60, 120, 180, 240].includes(interval)) return json({ message: "Choose a valid reminder interval" }, 400);
            const quietStart = body.quietStart ?? "00:00", quietEnd = body.quietEnd ?? "00:00";
            const times = [body.wakeStart, body.wakeEnd, quietStart, quietEnd];
            if (!times.every(validWaterTime) || body.wakeStart === body.wakeEnd)
              return json({ message: "Choose valid waking and quiet hours" }, 400);
            if (typeof body.pauseToday !== "boolean") return json({ message: "Invalid pause setting" }, 400);
            await query(env,
              `INSERT INTO water_intake_preferences
                (user_id,daily_goal_ml,clinician_limit,reminders_enabled,interval_minutes,wake_start,wake_end,quiet_start,quiet_end,paused_local_date)
               VALUES (?,?,?,?,?,?,?,?,?,?) ON DUPLICATE KEY UPDATE daily_goal_ml=VALUES(daily_goal_ml),clinician_limit=VALUES(clinician_limit),
                reminders_enabled=VALUES(reminders_enabled),interval_minutes=VALUES(interval_minutes),wake_start=VALUES(wake_start),
                wake_end=VALUES(wake_end),quiet_start=VALUES(quiet_start),quiet_end=VALUES(quiet_end),paused_local_date=VALUES(paused_local_date)`,
              [actor.id, goal, body.clinicianLimit ? 1 : 0, body.remindersEnabled ? 1 : 0, interval,
                body.wakeStart, body.wakeEnd, quietStart, quietEnd, body.pauseToday ? localDate : null]);
            return json({ state: await waterSnapshot(env, actor.id, localDate, zone) });
          }
          if (path === "/api/water/reminders/snooze" && request.method === "POST") {
            const { body, error } = await requestBody(request);
            if (error || ![0, 60].includes(body.minutes)) return json({ message: "Choose a one-hour snooze or resume reminders" }, 400);
            const [updated] = await query<Json>(env,
              `UPDATE water_intake_preferences SET snoozed_until=${body.minutes === 60 ? "DATE_ADD(UTC_TIMESTAMP(3),INTERVAL 1 HOUR)" : "NULL"}
               WHERE user_id=? AND reminders_enabled=1 AND clinician_limit=0`, [actor.id]);
            if (Number(updated.affectedRows) !== 1) return json({ message: "Enable water reminders before snoozing" }, 409);
            return json({ state: await waterSnapshot(env, actor.id, localDate, zone) });
          }
        } catch (error) {
          if (waterSchemaMissing(error)) return json({ message: "Water tracking is awaiting database setup" }, 503);
          throw error;
        }
      }

      if (path === "/api/quick-symptoms" && (request.method === "GET" || request.method === "POST")) {
        if (actor.role?.toUpperCase() !== "PATIENT") return json({ message: "Only patients can manage their symptom records" }, 403);
        try {
          if (request.method === "GET") {
            const [rows] = await query<Json[]>(env,
              `SELECT se.id,se.symptom,se.severity,
                DATE_FORMAT(se.onset_at,'%Y-%m-%dT%H:%i:%s.%fZ') AS onsetAt,
                se.time_zone AS timeZone,se.medication_id AS medicationId,m.name AS medicationName,se.notes
               FROM symptom_entries se
               LEFT JOIN medications m ON m.id=se.medication_id AND m.user_id=se.user_id
               WHERE se.user_id=? ORDER BY se.onset_at DESC,se.id DESC LIMIT 3`, [actor.id]);
            return json(rows);
          }

          const { body, error } = await requestBody(request);
          if (error) return json({ message: "Invalid JSON request body" }, 400);
          const parsed = parseQuickSymptomInput(body, actor.time_zone);
          if (!parsed.value) return json({ message: parsed.error || "Invalid symptom record" }, 400);
          const input = parsed.value;
          if (input.medicationId !== null) {
            const [medications] = await query<Json[]>(env,
              "SELECT id FROM medications WHERE id=? AND user_id=? LIMIT 1", [input.medicationId, actor.id]);
            if (!medications.length) return json({ message: "Choose one of your own medications" }, 400);
          }
          const [insert] = await query<Json>(env,
            `INSERT INTO symptom_entries
              (user_id,medication_id,symptom,severity,onset_at,time_zone,notes,possible_side_effect,status,created_at,updated_at)
             VALUES (?,?,?,?,?,?,?,0,'ONGOING',UTC_TIMESTAMP(6),UTC_TIMESTAMP(6))`,
            [actor.id, input.medicationId, input.symptom, input.severity, mysqlUtcDateTime(input.onsetAt), input.timeZone, input.notes]);
          return json({
            id: Number(insert.insertId), symptom: input.symptom, severity: input.severity,
            onsetAt: input.onsetAt.toISOString(), timeZone: input.timeZone,
            medicationId: input.medicationId, notes: input.notes
          }, 201);
        } catch (err) {
          if (optionalTableMissing(err, "symptom_entries")) {
            return json({ message: "Quick symptom logging requires the existing symptom_entries schema" }, 503);
          }
          throw err;
        }
      }

      const symptomDetailMatch = path.match(/^\/api\/quick-symptoms\/([^/]+)$/);
      if (symptomDetailMatch && ["GET", "PUT", "DELETE"].includes(request.method)) {
        if (actor.role?.toUpperCase() !== "PATIENT") return json({ message: "Only patients can access their symptom records" }, 403);
        const rawSymptomId = symptomDetailMatch[1];
        const symptomId = Number(rawSymptomId);
        if (!/^\d+$/.test(rawSymptomId) || !Number.isSafeInteger(symptomId) || symptomId < 1)
          return json({ message: "Invalid symptom record identifier" }, 400);
        try {
          if (request.method === "DELETE") {
            const [deleted] = await query<Json>(env,
              "DELETE FROM symptom_entries WHERE id=? AND user_id=?", [symptomId, actor.id]);
            if (!Number(deleted.affectedRows)) return json({ message: "Symptom record not found" }, 404);
            return json({ deleted: true });
          }
          if (request.method === "PUT") {
            const { body, error } = await requestBody(request);
            if (error) return json({ message: "Invalid JSON request body" }, 400);
            const parsed = parseQuickSymptomInput(body, actor.time_zone);
            if (!parsed.value) return json({ message: parsed.error || "Invalid symptom record" }, 400);
            const input = parsed.value;
            const [owned] = await query<Json[]>(env,
              "SELECT id FROM symptom_entries WHERE id=? AND user_id=? LIMIT 1", [symptomId, actor.id]);
            if (!owned.length) return json({ message: "Symptom record not found" }, 404);
            if (input.medicationId !== null) {
              const [medications] = await query<Json[]>(env,
                "SELECT id FROM medications WHERE id=? AND user_id=? LIMIT 1", [input.medicationId, actor.id]);
              if (!medications.length) return json({ message: "Choose one of your own medications" }, 400);
            }
            await query(env,
              `UPDATE symptom_entries SET medication_id=?,symptom=?,severity=?,onset_at=?,time_zone=?,notes=?,updated_at=UTC_TIMESTAMP(6)
               WHERE id=? AND user_id=?`,
              [input.medicationId, input.symptom, input.severity, mysqlUtcDateTime(input.onsetAt), input.timeZone, input.notes, symptomId, actor.id]);
            return json({ id: symptomId, symptom: input.symptom, severity: input.severity,
              onsetAt: input.onsetAt.toISOString(), timeZone: input.timeZone,
              medicationId: input.medicationId, notes: input.notes });
          }
          const [rows] = await query<Json[]>(env,
            `SELECT se.id,se.symptom,se.severity,
              DATE_FORMAT(se.onset_at,'%Y-%m-%dT%H:%i:%s.%fZ') AS onsetAt,
              se.time_zone AS timeZone,se.medication_id AS medicationId,m.name AS medicationName,se.notes
             FROM symptom_entries se
             LEFT JOIN medications m ON m.id=se.medication_id AND m.user_id=se.user_id
             WHERE se.id=? AND se.user_id=? LIMIT 1`, [symptomId, actor.id]);
          if (!rows.length) return json({ message: "Symptom record not found" }, 404);
          return json(rows[0]);
        } catch (err) {
          if (optionalTableMissing(err, "symptom_entries")) {
            return json({ message: "Quick symptom logging requires the existing symptom_entries schema" }, 503);
          }
          throw err;
        }
      }

      // Patient-initiated links are the only caregiver authorization source.
      // Legacy users.patient_email is intentionally ignored for access control.
      if (path === "/api/caregiver/invitations" && request.method === "POST") {
        if (actor.role?.toUpperCase() !== "PATIENT") return json({ message: "Only a patient can invite a caregiver" }, 403);
        const { body: b, error } = await requestBody(request);
        if (error) return json({ message: "Invalid JSON" }, 400);
        const email = String(b.email || "").trim().toLowerCase();
        const permissions = validateCaregiverPermissions(b.permissions);
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254 || email === actor.email.toLowerCase()) {
          return json({ message: "Enter a valid caregiver account email" }, 400);
        }
        if (!permissions || b.consentGiven !== true || (permissions.patientApprovedChatAlerts && b.chatbotConsentGiven !== true)) {
          return json({ message: "Review the selected permissions and confirm consent before sending" }, 400);
        }
        try {
          const [targetRows] = await query<User[]>(env, "SELECT id,role FROM users WHERE email=? LIMIT 1", [email]);
          if (targetRows[0] && String(targetRows[0].role).toUpperCase() !== "CAREGIVER") return json({ message: "The invited account must have the caregiver role" }, 400);
          const [rateRows] = await query<Json[]>(env,
            "SELECT COUNT(*) AS n FROM caregiver_invitations WHERE patient_id=? AND created_at>=DATE_SUB(NOW(),INTERVAL 1 DAY)", [actor.id]);
          if (Number(rateRows[0]?.n || 0) >= 10) return json({ message: "Invitation limit reached. Try again tomorrow." }, 429);
          await query(env, "UPDATE caregiver_invitations SET status='EXPIRED' WHERE patient_id=? AND caregiver_email=? AND status='PENDING' AND expires_at<=NOW(3)", [actor.id, email]);
          const [existingRows] = await query<Json[]>(env,
            "SELECT id FROM caregiver_invitations WHERE patient_id=? AND caregiver_email=? AND status='PENDING' AND expires_at>NOW() LIMIT 1", [actor.id, email]);
          if (existingRows.length) return json({ message: "An invitation is already pending for this email" }, 409);
          const [insert] = await query<Json>(env,
            `INSERT INTO caregiver_invitations
             (patient_id,caregiver_email,status,can_view_medication_schedule,can_view_adherence_history,can_view_symptoms,can_view_water_intake,receive_missed_dose_alerts,receive_chatbot_alerts,patient_consent_at,chatbot_consent_at,expires_at,created_at)
             VALUES (?,?,'PENDING',?,?,?,?,?,?,NOW(3),IF(?=1,NOW(3),NULL),DATE_ADD(NOW(3),INTERVAL 7 DAY),NOW(3))`,
            [actor.id, email, permissions.viewMedicationSchedule, permissions.viewAdherenceHistory,
              permissions.viewSymptoms, permissions.viewWaterIntake, permissions.missedDoseAlerts,
              permissions.patientApprovedChatAlerts, permissions.patientApprovedChatAlerts]);
          return json({ invitationId: Number(insert.insertId), email, status: "PENDING", expiresInDays: 7 }, 201);
        } catch (err) {
          if (optionalTableMissing(err, "caregiver_invitations")) return json({ message: "Caregiver support requires the caregiver database migration" }, 503);
          if ((err as any)?.code === "ER_DUP_ENTRY") return json({ message: "An invitation is already pending for this email" }, 409);
          throw err;
        }
      }

      if (path === "/api/caregiver/invitations" && request.method === "GET") {
        if (actor.role?.toUpperCase() !== "CAREGIVER") return json({ message: "Caregiver account required" }, 403);
        try {
          await query(env, "UPDATE caregiver_invitations SET status='EXPIRED' WHERE caregiver_email=? AND status='PENDING' AND expires_at<=NOW()", [actor.email.toLowerCase()]);
          const [rows] = await query<Json[]>(env,
            `SELECT i.id AS invitationId,u.name AS patientName,i.can_view_medication_schedule AS viewMedicationSchedule,
              i.can_view_adherence_history AS viewAdherenceHistory,i.can_view_symptoms AS viewSymptoms,
              i.can_view_water_intake AS viewWaterIntake,i.receive_missed_dose_alerts AS missedDoseAlerts,
              i.receive_chatbot_alerts AS patientApprovedChatAlerts,i.expires_at AS expiresAt
             FROM caregiver_invitations i JOIN users u ON u.id=i.patient_id
             WHERE i.caregiver_email=? AND i.status='PENDING' AND i.expires_at>NOW() ORDER BY i.created_at DESC`, [actor.email.toLowerCase()]);
          return json(rows);
        } catch (err) {
          if (optionalTableMissing(err, "caregiver_invitations")) return json({ message: "Caregiver support database migration is required" }, 503);
          throw err;
        }
      }

      const acceptInvite = path.match(/^\/api\/caregiver\/invitations\/(\d+)\/accept$/);
      if (acceptInvite && request.method === "POST") {
        if (actor.role?.toUpperCase() !== "CAREGIVER") return json({ message: "Caregiver account required" }, 403);
        const db = await getDbConnection(env);
        try {
          const relationship = await transact(db, async () => {
            const [rows] = await query<Json[]>(db,
              `SELECT * FROM caregiver_invitations WHERE id=? AND caregiver_email=? AND status='PENDING' AND expires_at>NOW() FOR UPDATE`,
              [Number(acceptInvite[1]), actor.email.toLowerCase()]);
            const invite = rows[0];
            if (!invite) return null;
            const [updated] = await query<Json>(db,
              "UPDATE caregiver_invitations SET status='ACCEPTED',accepted_at=NOW() WHERE id=? AND status='PENDING'", [invite.id]);
            if (Number(updated.affectedRows) !== 1) return null;
            await query(db,
              `INSERT INTO caregiver_relationships
               (patient_id,caregiver_user_id,status,can_view_medication_schedule,can_view_adherence_history,can_view_symptoms,can_view_water_intake,receive_missed_dose_alerts,receive_chatbot_alerts,patient_consent_at,chatbot_consent_at,created_at,updated_at)
               VALUES (?,?,'ACTIVE',?,?,?,?,?,?,?, ?,NOW(),NOW())
               ON DUPLICATE KEY UPDATE status='ACTIVE',can_view_medication_schedule=VALUES(can_view_medication_schedule),
               can_view_adherence_history=VALUES(can_view_adherence_history),can_view_symptoms=VALUES(can_view_symptoms),
               can_view_water_intake=VALUES(can_view_water_intake),receive_missed_dose_alerts=VALUES(receive_missed_dose_alerts),
               receive_chatbot_alerts=VALUES(receive_chatbot_alerts),patient_consent_at=VALUES(patient_consent_at),
               chatbot_consent_at=VALUES(chatbot_consent_at),revoked_at=NULL,updated_at=NOW()`,
              [invite.patient_id, actor.id, invite.can_view_medication_schedule, invite.can_view_adherence_history,
                invite.can_view_symptoms, invite.can_view_water_intake,
                invite.receive_missed_dose_alerts, invite.receive_chatbot_alerts, invite.patient_consent_at,
                invite.receive_chatbot_alerts ? invite.chatbot_consent_at : null]);
            return { patientId: Number(invite.patient_id), status: "ACTIVE" };
          });
          return relationship ? json(relationship) : json({ message: "Invitation is expired, canceled, or not addressed to this account" }, 404);
        } catch (err) {
          if (optionalTableMissing(err, "caregiver_invitations") || optionalTableMissing(err, "caregiver_relationships")) return json({ message: "Caregiver support database migration is required" }, 503);
          throw err;
        } finally { await db.end(); }
      }

      if (path === "/api/caregiver/chat/threads" && request.method === "GET") {
        if (!["PATIENT", "CAREGIVER"].includes(actor.role?.toUpperCase() || "")) return json({ message: "Patient or caregiver account required" }, 403);
        const db = await getDbConnection(env);
        try { return json({ threads: await chatThreads(db, actor.id) }); }
        catch (err) { if (optionalTableMissing(err, "caregiver_chat_messages")) return json({ message: "Caregiver chat migration is required" }, 503); throw err; }
        finally { await db.end(); }
      }
      const chatThread = path.match(/^\/api\/caregiver\/chat\/threads\/(\d+)(?:\/(messages|read))?$/);
      if (chatThread) {
        if (!["PATIENT", "CAREGIVER"].includes(actor.role?.toUpperCase() || "")) return json({ message: "Patient or caregiver account required" }, 403);
        const relationshipId = Number(chatThread[1]);
        if (!validChatId(relationshipId)) return json({ message: "Invalid conversation" }, 400);
        const action = chatThread[2];
        const db = await getDbConnection(env);
        try {
          const [authorized] = await query<Json[]>(db, `SELECT id FROM caregiver_relationships
            WHERE id=? AND (patient_id=? OR caregiver_user_id=?) AND status='ACTIVE' AND patient_consent_at IS NOT NULL LIMIT 1`,
            [relationshipId, actor.id, actor.id]);
          if (!authorized.length) return json({ message: "Conversation unavailable" }, 404);
          if (action === "messages" && request.method === "GET") {
            const after = Number(url.searchParams.get("after") || 0);
            const before = Number(url.searchParams.get("before") || 0);
            if (!Number.isSafeInteger(after) || after < 0 || !Number.isSafeInteger(before) || before < 0 || (after && before)) return json({ message: "Invalid message cursor" }, 400);
            return json({ messages: await chatMessages(db, relationshipId, actor.id, after, before) });
          }
          if (action === "messages" && request.method === "POST") {
            const { body: b, error } = await requestBody(request);
            if (error || !validChatRequestId(b.requestId) || typeof b.message !== "string" ||
                !b.message.trim() || b.message.length > 2000 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(b.message))
              return json({ message: "Enter a message up to 2000 characters" }, 400);
            const message = await sendChatMessage(db, relationshipId, actor.id, b.requestId, b.message.trim());
            return message ? json({ message }, 201) : json({ message: "Conversation unavailable" }, 404);
          }
          if (action === "read" && request.method === "POST") return json({ marked: await markChatRead(db, relationshipId, actor.id) });
          return json({ message: "Unsupported conversation action" }, 405);
        } catch (err) { if (optionalTableMissing(err, "caregiver_chat_messages")) return json({ message: "Caregiver chat migration is required" }, 503); throw err; }
        finally { await db.end(); }
      }

      if (path === "/api/caregiver/relationships" && request.method === "GET") {
        if (actor.role?.toUpperCase() !== "PATIENT") return json({ message: "Patient account required" }, 403);
        try {
          const [rows] = await query<Json[]>(env,
            `SELECT r.id AS relationshipId,u.name AS caregiverName,u.email AS caregiverEmail,r.status,
              r.can_view_medication_schedule AS viewMedicationSchedule,r.can_view_adherence_history AS viewAdherenceHistory,
              r.can_view_symptoms AS viewSymptoms,r.can_view_water_intake AS viewWaterIntake,
              r.receive_missed_dose_alerts AS missedDoseAlerts,r.receive_chatbot_alerts AS patientApprovedChatAlerts
             FROM caregiver_relationships r JOIN users u ON u.id=r.caregiver_user_id WHERE r.patient_id=? ORDER BY r.updated_at DESC`, [actor.id]);
          const [invitations] = await query<Json[]>(env,
            "SELECT id AS invitationId,caregiver_email AS caregiverEmail,status,expires_at AS expiresAt FROM caregiver_invitations WHERE patient_id=? ORDER BY created_at DESC LIMIT 50", [actor.id]);
          return json({ relationships: rows, invitations });
        } catch (err) {
          if (optionalTableMissing(err, "caregiver_relationships") || optionalTableMissing(err, "caregiver_invitations")) return json({ message: "Caregiver support database migration is required" }, 503);
          throw err;
        }
      }

      const patientList = path === "/api/caregiver/patients" && request.method === "GET";
      if (patientList) {
        if (actor.role?.toUpperCase() !== "CAREGIVER") return json({ message: "Caregiver account required" }, 403);
        try {
          const [rows] = await query<Json[]>(env,
            `SELECT r.id AS relationshipId,u.id AS patientId,u.name AS patientName,u.time_zone AS patientTimeZone,
              r.can_view_medication_schedule AS viewMedicationSchedule,r.can_view_adherence_history AS viewAdherenceHistory,
              r.can_view_symptoms AS viewSymptoms,r.can_view_water_intake AS viewWaterIntake,
              r.receive_missed_dose_alerts AS missedDoseAlerts,r.receive_chatbot_alerts AS patientApprovedChatAlerts
             FROM caregiver_relationships r JOIN users u ON u.id=r.patient_id
             WHERE r.caregiver_user_id=? AND r.status='ACTIVE' ORDER BY r.created_at DESC`, [actor.id]);
          return json(rows);
        } catch (err) {
          if (optionalTableMissing(err, "caregiver_relationships")) return json({ message: "Caregiver support database migration is required" }, 503);
          throw err;
        }
      }

      // Health sharing is read-only and requires separate, explicit patient
      // permissions. The caregiver's own records are never substituted.
      const sharedHealth = path.match(/^\/api\/caregiver\/patients\/(\d+)\/(water|symptoms)$/);
      if (sharedHealth && request.method === "GET") {
        if (actor.role?.toUpperCase() !== "CAREGIVER") return json({ message: "Caregiver account required" }, 403);
        const patient = await getUser(env, Number(sharedHealth[1]));
        if (!patient || patient.role?.toUpperCase() !== "PATIENT") return json({ message: "Patient not found" }, 404);
        const section = sharedHealth[2];
        if (!await accessible(env, actor, patient, section === "water" ? "viewWaterIntake" : "viewSymptoms")) {
          return json({ message: "Patient has not shared this information" }, 403);
        }
        if (section === "water") {
          const zone = canonicalTimeZone(patient.time_zone) || "UTC";
          const today = waterLocalDate(new Date(), zone)!;
          const state = await waterSnapshot(env, patient.id, today, zone);
          const [history] = await query<Json[]>(env,
            `SELECT DATE_FORMAT(local_date,'%Y-%m-%d') AS localDate,SUM(amount_ml) AS totalMl
             FROM water_intake_entries WHERE user_id=? AND local_date BETWEEN DATE_SUB(?,INTERVAL 6 DAY) AND ?
             GROUP BY local_date ORDER BY local_date DESC`, [patient.id, today, today]);
          return json({ localDate: today, totalMl: state.totalMl, dailyGoalMl: state.preferences.dailyGoalMl,
            history: history.map(row => ({ localDate: row.localDate, totalMl: Number(row.totalMl) })) });
        }
        const [rows] = await query<Json[]>(env,
          `SELECT se.id,se.symptom,se.severity,DATE_FORMAT(se.onset_at,'%Y-%m-%dT%H:%i:%s.%fZ') AS onsetAt,
             se.notes,m.name AS medicationName FROM symptom_entries se
             LEFT JOIN medications m ON m.id=se.medication_id AND m.user_id=se.user_id
           WHERE se.user_id=? ORDER BY se.onset_at DESC,se.id DESC LIMIT 30`, [patient.id]);
        return json({ records: rows });
      }

      const relationshipAction = path.match(/^\/api\/caregiver\/relationships\/(\d+)$/);
      if (relationshipAction && (request.method === "PATCH" || request.method === "DELETE")) {
        if (actor.role?.toUpperCase() !== "PATIENT") return json({ message: "Patient account required" }, 403);
        try {
          if (request.method === "DELETE") {
            const [result] = await query<Json>(env,
              `UPDATE caregiver_relationships SET status='REVOKED',can_view_medication_schedule=0,can_view_adherence_history=0,
               can_view_symptoms=0,can_view_water_intake=0,receive_missed_dose_alerts=0,receive_chatbot_alerts=0,chatbot_consent_at=NULL,revoked_at=NOW(),updated_at=NOW()
               WHERE id=? AND patient_id=? AND status='ACTIVE'`, [Number(relationshipAction[1]), actor.id]);
            if (!Number(result.affectedRows)) return json({ message: "Relationship not found" }, 404);
            try { await query(env, `UPDATE emergency_events SET share_location=0,latitude=NULL,longitude=NULL,accuracy_m=NULL,location_note=NULL,location_updated_at=NULL
              WHERE user_id=? AND status='ACTIVE' AND NOT EXISTS
              (SELECT 1 FROM caregiver_relationships r WHERE r.patient_id=? AND r.status='ACTIVE' AND r.patient_consent_at IS NOT NULL)`, [actor.id, actor.id]); }
            catch (err) {
              if (missingEmergencyAccuracyColumn(err)) await query(env, `UPDATE emergency_events SET share_location=0,latitude=NULL,longitude=NULL,location_note=NULL,location_updated_at=NULL
                WHERE user_id=? AND status='ACTIVE' AND NOT EXISTS
                (SELECT 1 FROM caregiver_relationships r WHERE r.patient_id=? AND r.status='ACTIVE' AND r.patient_consent_at IS NOT NULL)`, [actor.id, actor.id]);
              else if (!optionalTableMissing(err, "emergency_events")) throw err;
            }
            return json({ status: "REVOKED" });
          }
          const { body: b, error } = await requestBody(request);
          if (error) return json({ message: "Invalid JSON" }, 400);
          const permissions = validateCaregiverPermissions(b.permissions);
          if (!permissions || b.consentGiven !== true || (permissions.patientApprovedChatAlerts && b.chatbotConsentGiven !== true)) return json({ message: "Invalid permissions or missing consent" }, 400);
          const [result] = await query<Json>(env,
            `UPDATE caregiver_relationships SET can_view_medication_schedule=?,can_view_adherence_history=?,can_view_symptoms=?,can_view_water_intake=?,receive_missed_dose_alerts=?,
             receive_chatbot_alerts=?,chatbot_consent_at=IF(?=1,NOW(),NULL),updated_at=NOW()
             WHERE id=? AND patient_id=? AND status='ACTIVE'`,
            [permissions.viewMedicationSchedule, permissions.viewAdherenceHistory, permissions.viewSymptoms, permissions.viewWaterIntake, permissions.missedDoseAlerts,
              permissions.patientApprovedChatAlerts, permissions.patientApprovedChatAlerts, Number(relationshipAction[1]), actor.id]);
          return Number(result.affectedRows) ? json({ status: "ACTIVE", permissions }) : json({ message: "Relationship not found" }, 404);
        } catch (err) {
          if (optionalTableMissing(err, "caregiver_relationships")) return json({ message: "Caregiver support database migration is required" }, 503);
          throw err;
        }
      }

      const cancelInvite = path.match(/^\/api\/caregiver\/invitations\/(\d+)$/);
      if (cancelInvite && request.method === "DELETE") {
        if (actor.role?.toUpperCase() !== "PATIENT") return json({ message: "Patient account required" }, 403);
        try {
          const [result] = await query<Json>(env,
            "UPDATE caregiver_invitations SET status='CANCELLED',canceled_at=NOW() WHERE id=? AND patient_id=? AND status='PENDING'",
            [Number(cancelInvite[1]), actor.id]);
          return Number(result.affectedRows) ? json({ status: "CANCELLED" }) : json({ message: "Pending invitation not found" }, 404);
        } catch (err) {
          if (optionalTableMissing(err, "caregiver_invitations")) return json({ message: "Caregiver support database migration is required" }, 503);
          throw err;
        }
      }

      if (path === "/api/locations/suggestions" && request.method === "POST") {
        if (!["PATIENT", "CAREGIVER"].includes(actor.role?.toUpperCase() || "")) return json({ message: "Patient or caregiver account required" }, 403);
        const { body: b, error } = await requestBody(request);
        if (error) return json({ message: "Invalid JSON" }, 400);
        const placeQuery = validatePlaceSuggestionQuery(b);
        if (!placeQuery) return json({ message: "Enter at least three characters for place suggestions" }, 400);
        let googleError: unknown;
        if (env.GOOGLE_PLACES_API_KEY) {
          try {
            const suggestions = await searchGooglePlaceSuggestions(env.GOOGLE_PLACES_API_KEY, placeQuery);
            return json({ suggestions, provider: "google-places" });
          } catch (error) {
            googleError = error;
            console.warn("[Locations] Google autocomplete unavailable:", /^(PLACES_[A-Z_]+)$/.test((error as Error)?.message || "") ? (error as Error).message : "NETWORK_OR_TIMEOUT");
          }
        }
        try {
          const suggestions = await searchOpenStreetMapPlaces(placeQuery);
          return json({ suggestions, provider: "openstreetmap-photon" });
        } catch (error) {
          console.warn("[Locations] Public autocomplete unavailable:", /^(PLACES_[A-Z_]+)$/.test((error as Error)?.message || "") ? (error as Error).message : "NETWORK_OR_TIMEOUT");
          const rateLimited = String((googleError as Error)?.message || (error as Error)?.message).includes("RATE_LIMITED");
          const configurationError = String((googleError as Error)?.message).includes("CONFIGURATION_ERROR");
          return json({ code: rateLimited ? "PLACES_RATE_LIMITED" : configurationError ? "PLACES_CONFIGURATION_ERROR" : "PLACES_PROVIDER_UNAVAILABLE",
            message: rateLimited ? "Place search is busy. Please wait and try again." : configurationError ? "Place search is not configured correctly on this server. Try a typed search or contact support." : "Place suggestions are temporarily unavailable. You can still search the typed place." }, rateLimited ? 429 : configurationError ? 503 : 502);
        }
      }

      if (path === "/api/locations/hospitals" && request.method === "POST") {
        if (!["PATIENT", "CAREGIVER"].includes(actor.role?.toUpperCase() || "")) return json({ message: "Patient or caregiver account required" }, 403);
        const { body: b, error } = await requestBody(request);
        if (error) return json({ message: "Invalid JSON" }, 400);
        const search = validateHospitalSearch(b);
        if (!search) return json({ message: "Enter a city or neighborhood, or allow location access for a nearby search" }, 400);
        if (search.placeId && !env.GOOGLE_PLACES_API_KEY) return json({ code: "PLACES_NOT_CONFIGURED", message: "Selected Google place cannot be resolved on this server. Search by its name instead." }, 503);
        try {
          // Emergency coordinate lookups must not wait for Google's second and
          // third pages, then three serial Overpass hosts. Try the existing
          // providers concurrently and return the first real listing.
          const urgent = new URL(request.url).searchParams.get("urgent") === "1" &&
            search.latitude !== undefined && search.longitude !== undefined && !search.query && !search.placeId;
          if (urgent) {
            type UrgentHospital = Awaited<ReturnType<typeof searchOpenStreetMapHospitals>>[number]
              | Awaited<ReturnType<typeof searchGoogleHospitals>>[number];
            const lookup: Array<Promise<{ hospitals: UrgentHospital[]; provider: string }>> =
              [searchOpenStreetMapHospitals(search, fetch, 9_000).then(hospitals => ({ hospitals, provider: "openstreetmap" }))];
            if (env.GOOGLE_PLACES_API_KEY) lookup.push(searchGoogleHospitals(env.GOOGLE_PLACES_API_KEY, search, fetch, 1)
              .then(hospitals => ({ hospitals, provider: "google-places" })));
            const usable = lookup.map(task => task.then(result => {
              if (!result.hospitals.length) throw new Error("HOSPITALS_NO_RESULTS");
              return result;
            }));
            const result = await Promise.any(usable);
            return json({ ...result, searchLocation: { latitude: search.latitude, longitude: search.longitude } });
          }
          let hospitals;
          let provider: string | undefined;
          let searchLocation: { latitude: number; longitude: number; label?: string } | undefined;
          let googleHospitalError: unknown;
          if (search.placeId) {
            searchLocation = await resolveGooglePlace(env.GOOGLE_PLACES_API_KEY!, search.placeId);
            search.latitude = searchLocation.latitude;
            search.longitude = searchLocation.longitude;
          }
          if (env.GOOGLE_PLACES_API_KEY) {
            try {
              hospitals = await searchGoogleHospitals(env.GOOGLE_PLACES_API_KEY, search);
              if (hospitals.length) return json({ hospitals, provider: "google-places", searchLocation: searchLocation || (search.latitude !== undefined ? { latitude: search.latitude, longitude: search.longitude } : null) });
            } catch (error) {
              googleHospitalError = error;
              console.warn("[Locations] Google hospital search unavailable:", /^(HOSPITALS_[A-Z_]+)$/.test((error as Error)?.message || "") ? (error as Error).message : "NETWORK_OR_TIMEOUT");
              // Continue through the independent OpenStreetMap lookup paths.
            }
          }

          const results: any[] = [];
          const errors: unknown[] = [];
          let placeLookupSucceeded = false;
          let facilityLookupSucceeded = false;
          if (search.query) {
            try {
              const places = await searchOpenStreetMapPlaces(search.query);
              placeLookupSucceeded = true;
              if (places[0]) {
                searchLocation = { latitude: places[0].latitude, longitude: places[0].longitude, label: places[0].label };
                const nearby = await searchOpenStreetMapHospitals({ latitude: places[0].latitude, longitude: places[0].longitude });
                facilityLookupSucceeded = true;
                results.push(...nearby);
                if (nearby.length) provider = "openstreetmap-geocoded";
              }
            } catch (error) { errors.push(error); }
          }
          // A successful coordinate lookup already found nearby facilities.
          // Avoid a second expensive Overpass request for the same search.
          if (!results.length) {
            try {
              const direct = await searchOpenStreetMapHospitals(search);
              facilityLookupSucceeded = true;
              results.push(...direct);
              if (direct.length && !provider) provider = env.GOOGLE_PLACES_API_KEY ? "openstreetmap-fallback" : "openstreetmap";
            } catch (error) { errors.push(error); }
          }

          const unique = new Map<string, any>();
          for (const item of results) {
            const key = item.mapsUrl || `${String(item.name).toLowerCase()}@${item.latitude},${item.longitude}`;
            if (!unique.has(key)) unique.set(key, item);
          }
          hospitals = Array.from(unique.values()).slice(0, 30);
          if (!provider) provider = env.GOOGLE_PLACES_API_KEY ? "openstreetmap-fallback" : "openstreetmap";
          if (!facilityLookupSucceeded && !hospitals.length && (!search.query || !placeLookupSucceeded || errors.length > 0)) {
            throw googleHospitalError || new Error("HOSPITALS_PROVIDER_FAILED");
          }
          return json({ hospitals, provider, searchLocation: searchLocation || (search.latitude !== undefined ? { latitude: search.latitude, longitude: search.longitude } : null) });
        } catch (error) {
          console.warn("[Locations] Hospital search unavailable:", /^(HOSPITALS_[A-Z_]+|PLACES_[A-Z_]+)$/.test((error as Error)?.message || "") ? (error as Error).message : "NETWORK_OR_TIMEOUT");
          const rateLimited = String((error as Error)?.message).includes("RATE_LIMITED");
          const configurationError = String((error as Error)?.message).includes("CONFIGURATION_ERROR");
          return json({ code: rateLimited ? "HOSPITALS_RATE_LIMITED" : configurationError ? "HOSPITALS_CONFIGURATION_ERROR" : "HOSPITALS_PROVIDER_UNAVAILABLE",
            message: rateLimited ? "Hospital search is busy. Please wait and try again." : configurationError ? "Hospital search is not configured correctly on this server. Contact support." : "Hospital listings are unavailable right now. Please try again or use local emergency services." }, rateLimited ? 429 : configurationError ? 503 : 502);
        }
      }

      if (path === "/api/emergency/region" && request.method === "GET") {
        return json({ region: emergencyRegionForCountry((request as Request & { cf?: { country?: string } }).cf?.country) });
      }

      if (path === "/api/emergency/assess" && request.method === "POST") {
        if (actor.role?.toUpperCase() !== "PATIENT") return json({ message: "Patient account required" }, 403);
        const { body: b, error } = await requestBody(request);
        if (error || typeof b.message !== "string" || b.message.length > 2000) return json({ message: "Valid message is required" }, 400);
        return json({ possibleEmergency: detectEmergencyRisk(b.message)?.level === "POSSIBLE_EMERGENCY" });
      }

      // Emergency calling remains a client-side tel: action; these endpoints
      // only persist a patient-owned event and notify currently approved caregivers.
      if (path === "/api/emergency/events" && request.method === "POST") {
        if (actor.role?.toUpperCase() !== "PATIENT") return json({ message: "Patient account required" }, 403);
        const { body: b, error } = await requestBody(request);
        if (error || b.confirmed !== true || !emergencyEventId(b.requestId) || typeof b.shareLocation !== "boolean" ||
            (b.location !== undefined && !validEmergencyLocation(b.location))) return json({ message: "Valid emergency alert details are required" }, 400);
        const db = await getDbConnection(env);
        try {
          const created = await createEmergencyEvent(db, actor.id, b.requestId, "MANUAL", b.shareLocation);
          if (!created.event) return json({ message: "Emergency event unavailable" }, 503);
          if (b.location && Number(created.event.share_location) === 1) await updateEmergencyLocation(db, created.event.id, actor.id, b.location);
          const result = await dispatchEmergencyEvent(db, { eventId: created.event.id, patientId: actor.id,
            patientName: actor.name || "A linked person", frontendOrigin: DEFAULT_FRONTEND_ORIGIN,
            config: () => vapidConfig(env),
            push: (subscription, payload, config) => (env.TEST_PUSH_SENDER ?? sendWebPush)(subscription, payload, config,
              (input, init) => fetch(input, { ...init, signal: AbortSignal.timeout(5000) })),
            email: message => env.TEST_DB_FACTORY
              ? env.TEST_EMERGENCY_EMAIL_SENDER ? env.TEST_EMERGENCY_EMAIL_SENDER(message) : Promise.reject(new Error("Test email sender missing"))
              : sendEmail(env, message) });
          return json({ eventId: created.event.id, ...result }, 201);
        } finally { await db.end(); }
      }

      if (path === "/api/emergency/events" && request.method === "GET") {
        const db = await getDbConnection(env);
        try {
          const sql = actor.role?.toUpperCase() === "PATIENT"
            ? "SELECT e.id,e.status,DATE_FORMAT(e.created_at,'%Y-%m-%d %H:%i:%s.%f') AS createdAt,u.name AS patientName FROM emergency_events e JOIN users u ON u.id=e.user_id WHERE e.user_id=? ORDER BY e.created_at DESC LIMIT 20"
            : "SELECT e.id,e.status,DATE_FORMAT(e.created_at,'%Y-%m-%d %H:%i:%s.%f') AS createdAt,u.name AS patientName FROM emergency_events e JOIN users u ON u.id=e.user_id JOIN caregiver_relationships r ON r.patient_id=e.user_id AND r.caregiver_user_id=? AND r.status='ACTIVE' AND r.patient_consent_at IS NOT NULL ORDER BY e.created_at DESC LIMIT 20";
          const [events] = await query<Json[]>(db, sql, [actor.id]);
          return json({ events: events.map(event => ({ ...event, createdAt: emergencyUtcIso(event.createdAt) })) });
        } finally { await db.end(); }
      }

      const emergencyEventPath = /^\/api\/emergency\/events\/([0-9a-f-]{36})(?:\/(location|stop-sharing|resolve|respond))?$/i.exec(path);
      if (emergencyEventPath) {
        const eventId = emergencyEventPath[1], action = emergencyEventPath[2];
        if (!emergencyEventId(eventId)) return json({ message: "Invalid emergency event" }, 400);
        const db = await getDbConnection(env);
        try {
          if (!action && request.method === "GET") {
            const event = await emergencyEventForActor(db, eventId, actor.id);
            return event ? json({ event }) : json({ message: "Emergency event not found" }, 404);
          }
          const { body: b, error } = await requestBody(request);
          if (error || request.method !== "POST") return json({ message: "Invalid emergency action" }, 400);
          if (action === "location" && actor.role?.toUpperCase() === "PATIENT")
            return json({ updated: await updateEmergencyLocation(db, eventId, actor.id, b.location, b.note) });
          if (action === "stop-sharing" && actor.role?.toUpperCase() === "PATIENT")
            return json({ updated: await stopEmergencySharing(db, eventId, actor.id) });
          if (action === "resolve" && actor.role?.toUpperCase() === "PATIENT")
            return json({ updated: await resolveEmergencyEvent(db, eventId, actor.id) });
          if (action === "respond" && actor.role?.toUpperCase() === "CAREGIVER" && ["ACKNOWLEDGED", "RESPONDING"].includes(String(b.status)))
            return json({ updated: await respondToEmergency(db, eventId, actor.id, b.status) });
          return json({ message: "Emergency action not permitted" }, 403);
        } finally { await db.end(); }
      }

      if (path === "/api/emergency/profile" && ["GET", "PUT"].includes(request.method)) {
        if (actor.role?.toUpperCase() !== "PATIENT") return json({ message: "Patient account required" }, 403);
        const db = await getDbConnection(env);
        try {
          if (request.method === "GET") {
            const [rows] = await query<Json[]>(db, "SELECT allergies,medications,conditions,blood_group AS bloodGroup,notes,share_with_caregivers AS shareWithCaregivers FROM emergency_medical_profiles WHERE user_id=?", [actor.id]);
            return json({ profile: rows[0] ?? null });
          }
          const { body: b, error } = await requestBody(request);
          if (error || typeof b.shareWithCaregivers !== "boolean" || ["allergies", "medications", "conditions", "bloodGroup", "notes"].some(key => typeof b[key] !== "string" || b[key].length > (key === "bloodGroup" ? 8 : 500)))
            return json({ message: "Invalid emergency profile" }, 400);
          await query(db, `INSERT INTO emergency_medical_profiles (user_id,allergies,medications,conditions,blood_group,notes,share_with_caregivers)
            VALUES (?,?,?,?,?,?,?) ON DUPLICATE KEY UPDATE allergies=VALUES(allergies),medications=VALUES(medications),conditions=VALUES(conditions),blood_group=VALUES(blood_group),notes=VALUES(notes),share_with_caregivers=VALUES(share_with_caregivers)`,
            [actor.id, b.allergies.trim(), b.medications.trim(), b.conditions.trim(), b.bloodGroup.trim(), b.notes.trim(), Number(b.shareWithCaregivers)]);
          return json({ saved: true });
        } finally { await db.end(); }
      }

      if (path === "/api/emergency/settings" && request.method === "GET") {
        if (actor.role?.toUpperCase() !== "PATIENT") return json({ message: "Patient account required" }, 403);
        try {
          const db = await getDbConnection(env);
          try { return json({ settings: await emergencySettings(db, actor.id) }); }
          finally { await db.end(); }
        } catch (err) {
          if (optionalTableMissing(err, "emergency_sharing_settings")) return json({ message: "Emergency sharing migration is required" }, 503);
          throw err;
        }
      }

      if (path === "/api/emergency/settings" && request.method === "PUT") {
        if (actor.role?.toUpperCase() !== "PATIENT") return json({ message: "Patient account required" }, 403);
        const { body: b, error } = await requestBody(request);
        if (error || typeof b.enabled !== "boolean" || typeof b.shareLocation !== "boolean" ||
            ((b.enabled || b.shareLocation) && (b.confirmed !== true || b.consentVersion !== EMERGENCY_CONSENT_VERSION)))
          return json({ message: "Explicit, current emergency-sharing consent is required" }, 400);
        const db = await getDbConnection(env);
        try {
          let relationshipId = b.relationshipId == null ? null : Number(b.relationshipId);
          if (relationshipId !== null && (!Number.isSafeInteger(relationshipId) || relationshipId < 1)) return json({ message: "Invalid caregiver" }, 400);
          if ((b.enabled || b.shareLocation) && relationshipId === null) {
            const [approved] = await query<Json[]>(db, "SELECT id FROM caregiver_relationships WHERE patient_id=? AND status='ACTIVE' AND patient_consent_at IS NOT NULL ORDER BY id LIMIT 1", [actor.id]);
            relationshipId = approved[0]?.id ?? null;
          }
          if ((b.enabled || b.shareLocation) && relationshipId === null) return json({ message: "Link an approved caregiver before enabling alerts or location sharing" }, 400);
          const saved = await saveEmergencySettings(db, actor.id, b.enabled, b.shareLocation, relationshipId);
          if (!saved) return json({ message: "Caregiver is not approved for this account" }, 403);
          if (!b.shareLocation) {
            try { await query(db, "UPDATE emergency_events SET share_location=0,latitude=NULL,longitude=NULL,accuracy_m=NULL,location_note=NULL,location_updated_at=NULL WHERE user_id=? AND status='ACTIVE'", [actor.id]); }
            catch (err) {
              if (!missingEmergencyAccuracyColumn(err)) throw err;
              await query(db, "UPDATE emergency_events SET share_location=0,latitude=NULL,longitude=NULL,location_note=NULL,location_updated_at=NULL WHERE user_id=? AND status='ACTIVE'", [actor.id]);
            }
          }
          return json({ settings: await emergencySettings(db, actor.id) });
        } catch (err) {
          if (optionalTableMissing(err, "emergency_sharing_settings") || optionalTableMissing(err, "caregiver_relationships")) return json({ message: "Emergency sharing migration is required" }, 503);
          throw err;
        } finally { await db.end(); }
      }

      if (path === "/api/emergency/retry" && request.method === "POST") {
        if (actor.role?.toUpperCase() !== "PATIENT") return json({ message: "Patient account required" }, 403);
        const { body: b, error } = await requestBody(request);
        if (error || !emergencyEventId(b.eventId)) return json({ message: "Valid emergency event is required" }, 400);
        const db = await getDbConnection(env);
        try {
          const [events] = await query<Json[]>(db, "SELECT id FROM emergency_events WHERE id=? AND user_id=? LIMIT 1", [b.eventId, actor.id]);
          if (!events.length) return json({ message: "Emergency event not found" }, 404);
          const outcome = await dispatchEmergencyEvent(db, { eventId: events[0].id, patientId: actor.id,
            patientName: actor.name || "A linked person", frontendOrigin: DEFAULT_FRONTEND_ORIGIN,
            config: () => vapidConfig(env),
            push: (subscription, payload, config) => (env.TEST_PUSH_SENDER ?? sendWebPush)(subscription, payload, config,
              (input, init) => fetch(input, { ...init, signal: AbortSignal.timeout(5000) })),
            email: message => env.TEST_DB_FACTORY
              ? env.TEST_EMERGENCY_EMAIL_SENDER ? env.TEST_EMERGENCY_EMAIL_SENDER(message) : Promise.reject(new Error("Test email sender missing"))
              : sendEmail(env, message) });
          return json(outcome);
        } catch (err) {
          if (optionalTableMissing(err, "emergency_events")) return json({ message: "Emergency sharing migration is required" }, 503);
          throw err;
        } finally { await db.end(); }
      }

      // Chat content is never copied from AI history. The patient supplies the
      // exact short user-reported text and explicitly initiates each alert.
      if (path === "/api/caregiver/chat-alerts" && request.method === "POST") {
        if (actor.role?.toUpperCase() !== "PATIENT") return json({ message: "Patient account required" }, 403);
        const { body: b, error } = await requestBody(request);
        if (error) return json({ message: "Invalid JSON" }, 400);
        const relationshipId = Number(b.relationshipId);
        const requestId = String(b.requestId || "");
        const message = String(b.message || "").trim();
        if (!Number.isSafeInteger(relationshipId) || relationshipId < 1 || !/^[a-f0-9-]{16,64}$/i.test(requestId) || message.length < 1 || message.length > 240) {
          return json({ message: "Enter a short update (up to 240 characters) for an approved caregiver" }, 400);
        }
        const db = await getDbConnection(env);
        try {
          const [relations] = await query<Json[]>(db,
            `SELECT id,caregiver_user_id FROM caregiver_relationships WHERE id=? AND patient_id=? AND status='ACTIVE'
             AND receive_chatbot_alerts=1 AND chatbot_consent_at IS NOT NULL LIMIT 1`, [relationshipId, actor.id]);
          if (!relations[0]) return json({ message: "This caregiver has not been approved for patient updates" }, 403);
          const [rate] = await query<Json[]>(db,
            "SELECT COUNT(*) AS n FROM caregiver_alert_attempts WHERE relationship_id=? AND event_type='PATIENT_APPROVED_CHAT' AND created_at>=DATE_SUB(NOW(),INTERVAL 1 DAY)", [relationshipId]);
          if (Number(rate[0]?.n || 0) >= 3) return json({ message: "Daily update limit reached for this caregiver" }, 429);
          const [subs] = await query<Json[]>(db,
            `SELECT ps.id,ps.subscription_data,u.language_code FROM push_subscriptions ps
             JOIN users u ON u.id=ps.user_id WHERE ps.user_id=? AND ps.active=1`, [relations[0].caregiver_user_id]);
          if (!subs.length) return json({ message: "This caregiver has no active browser notification subscription" }, 409);
          const config = vapidConfig(env);
          let accepted = 0;
          const eventKey = `chat-${actor.id}-${relationshipId}-${requestId}`;
          for (const sub of subs) {
            const [claim] = await query<Json>(db,
              `INSERT IGNORE INTO caregiver_alert_attempts (event_key,event_type,relationship_id,subscription_id,outcome,attempt_count,lease_expires_at)
               VALUES (?,'PATIENT_APPROVED_CHAT',?,?, 'CLAIMED',1,DATE_ADD(NOW(3),INTERVAL 2 MINUTE))`, [eventKey, relationshipId, sub.id]);
            if (!Number(claim.affectedRows)) continue;
            let started = false;
            try {
              await db.beginTransaction();
              const [stillAllowed] = await query<Json[]>(db,
                `SELECT id FROM caregiver_relationships WHERE id=? AND patient_id=? AND caregiver_user_id=? AND status='ACTIVE'
                 AND receive_chatbot_alerts=1 AND chatbot_consent_at IS NOT NULL FOR UPDATE`, [relationshipId, actor.id, relations[0].caregiver_user_id]);
              if (!stillAllowed.length) {
                await query(db, "UPDATE caregiver_alert_attempts SET outcome='FAILED',error_category='consent-revoked' WHERE event_key=? AND relationship_id=? AND subscription_id=?", [eventKey, relationshipId, sub.id]);
                await db.commit();
                continue;
              }
              await query(db, "UPDATE caregiver_alert_attempts SET dispatch_started_at=NOW(3),lease_expires_at=DATE_ADD(NOW(3),INTERVAL 2 MINUTE) WHERE event_key=? AND relationship_id=? AND subscription_id=?", [eventKey, relationshipId, sub.id]);
              await db.commit();
              started = true;
              const result = await sendWebPush(JSON.parse(sub.subscription_data) as PushSubscriptionData,
                buildPatientApprovedUpdatePayload(message, relationshipId, requestId, sub.language_code), config);
              if (result.expired) await query(db, "UPDATE push_subscriptions SET active=0 WHERE id=?", [sub.id]);
              await query(db,
                "UPDATE caregiver_alert_attempts SET outcome=?,provider_status=?,error_category=? WHERE event_key=? AND relationship_id=? AND subscription_id=?",
                [result.ok ? "SENT" : result.expired ? "EXPIRED" : "FAILED", result.status ?? null, result.ok ? null : "provider", eventKey, relationshipId, sub.id]);
              if (result.ok) accepted++;
            } catch {
              try { await db.rollback(); } catch {}
              await query(db,
                "UPDATE caregiver_alert_attempts SET outcome=?,error_category='dispatch-result-unknown' WHERE event_key=? AND relationship_id=? AND subscription_id=?",
                [started ? "UNCERTAIN" : "FAILED", eventKey, relationshipId, sub.id]);
            }
          }
          return accepted ? json({ acceptedSubscriptions: accepted }) : json({ message: "No caregiver notification was accepted; check the caregiver subscription and try a new patient-approved update" }, 502);
        } catch (err) {
          if (optionalTableMissing(err, "caregiver_alert_attempts") || optionalTableMissing(err, "caregiver_relationships")) return json({ message: "Caregiver support database migration is required" }, 503);
          throw err;
        } finally { await db.end(); }
      }

      // Doctor-ready reports read only the authenticated actor's records. The
      // endpoint intentionally has no userId parameter, so a caller cannot
      // substitute another account's records in a report URL.
      if (path === "/api/health-reports" && request.method === "GET") {
        let from = url.searchParams.get("from") || "";
        const to = url.searchParams.get("to") || "";
        const allTime = from === "all";
        const validDate = (value: string) => {
          if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
          const [year, month, day] = value.split("-").map(Number);
          const check = new Date(Date.UTC(year, month - 1, day));
          return check.getUTCFullYear() === year && check.getUTCMonth() === month - 1 && check.getUTCDate() === day;
        };
        if ((!allTime && !validDate(from)) || !validDate(to) || (!allTime && from > to)) {
          return json({ message: "Provide a valid date range using YYYY-MM-DD with start on or before end." }, 400);
        }

        const zone = canonicalTimeZone(actor.time_zone) || "UTC";
        const today = zonedParts(Date.now(), zone).date;
        if (allTime) {
          const candidates: string[] = [];
          for (const [table, column] of [["medications", "start_date"], ["intake_logs", "date"], ["streak_dose_history", "local_date"], ["streak_legacy_evidence", "local_date"], ["symptom_entries", "onset_at"], ["water_intake_entries", "local_date"], ["vital_records", "recorded_at"], ["bmi_records", "created_at"]]) {
            try {
              const [rows] = await query<Json[]>(env, `SELECT MIN(${column}) AS first_record FROM ${table} WHERE ${table === "intake_logs" ? "marker_user_id" : "user_id"}=?`, [actor.id]);
              const firstValue = rows[0]?.first_record;
              const firstInstant = ["symptom_entries", "vital_records", "bmi_records"].includes(table) ? safeIsoDateTime(firstValue) : null;
              const first = firstInstant ? zonedParts(new Date(firstInstant).getTime(), zone).date : safeIsoDate(firstValue);
              if (first && first <= to) candidates.push(first);
            } catch (error) {
              if (!optionalTableMissing(error, table)) throw error;
            }
          }
          from = candidates.sort()[0] || to;
        }
        const dayCount = Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000) + 1;
        if (to > today || dayCount < 1 || dayCount > 366) {
          return json({ message: "Report dates cannot be in the future and the range cannot exceed 366 days." }, 400);
        }

        const nextDate = addLocalDays(to, 1);
        const localToSqlUtc = (date: string) => resolveLocalOccurrence(date, "00:00", zone).toISOString().slice(0, 19).replace("T", " ");
        const onsetFromUtc = localToSqlUtc(from);
        const onsetToUtc = localToSqlUtc(nextDate);
        const dateNotes: string[] = [];
        const [medicationRows] = await query<Json[]>(env,
          "SELECT m.id,m.name,m.dosage,m.instructions,m.start_date,m.end_date,GROUP_CONCAT(TIME_FORMAT(mt.time_of_day,'%H:%i') ORDER BY mt.time_of_day SEPARATOR ',') AS scheduled_times FROM medications m LEFT JOIN medication_times mt ON mt.medication_id=m.id WHERE m.user_id=? AND m.start_date<=? AND (m.end_date>=? OR m.end_date IS NULL) GROUP BY m.id",
          [actor.id, to, from]);

        const medications = medicationRows.map(row => ({
          id: Number(row.id), name: String(row.name || "Medication"), dosage: row.dosage || null, instructions: row.instructions || null,
          startDate: safeIsoDate(row.start_date), endDate: safeIsoDate(row.end_date),
          times: typeof row.scheduled_times === "string" ? row.scheduled_times.split(",").filter(Boolean) : []
        }));
        const scheduledByDate = new Map<string, number>();
        const scheduledSlots = new Set<string>();
        for (const medication of medications) {
          const first = medication.startDate && medication.startDate > from ? medication.startDate : from;
          const last = medication.endDate && medication.endDate < to ? medication.endDate : to;
          if (first > last || medication.times.length === 0) continue;
          for (let date = first; date <= last; date = addLocalDays(date, 1)) {
            scheduledByDate.set(date, (scheduledByDate.get(date) || 0) + medication.times.length);
            for (const time of medication.times) scheduledSlots.add(`${medication.id}:${date}:${time}`);
          }
        }

        const [doseRows] = await query<Json[]>(env,
          "SELECT l.id,DATE_FORMAT(l.date,'%Y-%m-%d') AS date,TIME_FORMAT(l.time,'%H:%i') AS time,l.medication_id AS medicationId,m.name AS medicineName,m.dosage,l.status FROM intake_logs l LEFT JOIN medications m ON m.id=l.medication_id AND m.user_id=l.marker_user_id WHERE l.marker_user_id=? AND l.date BETWEEN ? AND ? ORDER BY l.date,l.time,l.id",
          [actor.id, from, to]);
        const archivedRows = await archivedAdherenceRows(env, actor.id, from, to);
        for (const row of archivedRows) {
          doseRows.push(row);
          const slot = `${row.medicationId}:${row.date}:${row.time}`;
          if (!scheduledSlots.has(slot)) scheduledByDate.set(row.date, (scheduledByDate.get(row.date) || 0) + 1);
        }
        if (archivedRows.some(row => row.sourceType === "LEGACY")) dateNotes.push("Legacy dose actions are shown, but their full historical schedule could not be verified.");
        // Current-day schedule is a separate, read-only snapshot. It includes
        // upcoming doses that have no intake log or materialized occurrence yet.
        const [todayMedicationRows] = await query<Json[]>(env,
          `SELECT m.id,m.name,m.dosage,m.instructions,m.schedule_version,TIME_FORMAT(mt.time_of_day,'%H:%i') AS scheduled_time,
            (SELECT MAX(a.created_at) FROM activities a WHERE a.user_id=m.user_id AND a.related_entity_type='MEDICATION'
              AND a.related_entity_id=m.id AND a.type IN ('MEDICINE_ADDED','MEDICINE_RESCHEDULED')) AS schedule_effective_at
           FROM medications m JOIN medication_times mt ON mt.medication_id=m.id
           WHERE m.user_id=? AND m.active=1 AND m.start_date<=? AND (m.end_date>=? OR m.end_date IS NULL) ORDER BY mt.time_of_day,m.id`,
          [actor.id, today, today]);
        const [todayLogRows] = await query<Json[]>(env,
          "SELECT medication_id,TIME_FORMAT(time,'%H:%i') AS scheduled_time,status FROM intake_logs WHERE marker_user_id=? AND date=?",
          [actor.id, today]);
        let todayOccurrenceRows: Json[] = [];
        try {
          [todayOccurrenceRows] = await query<Json[]>(env,
            "SELECT medication_id,schedule_version,TIME_FORMAT(local_time,'%H:%i') AS scheduled_time,state,snooze_until FROM dose_occurrences WHERE user_id=? AND local_date=?",
            [actor.id, today]);
        } catch (error) {
          if (columnMissing(error, "snooze_until")) {
            [todayOccurrenceRows] = await query<Json[]>(env,
              "SELECT medication_id,schedule_version,TIME_FORMAT(local_time,'%H:%i') AS scheduled_time,state FROM dose_occurrences WHERE user_id=? AND local_date=?",
              [actor.id, today]);
          } else if (!optionalTableMissing(error, "dose_occurrences")) throw error;
        }
        const todayLogMap = new Map(todayLogRows.map(row => [`${row.medication_id}:${row.scheduled_time}`, String(row.status || "").toUpperCase()]));
        const todayOccurrenceMap = new Map(todayOccurrenceRows.map(row => [`${row.medication_id}:${row.scheduled_time}:${row.schedule_version ?? 1}`, row]));
        const nowInstant = Date.now();
        const todayMedicines = todayMedicationRows.map(row => {
          const time = String(row.scheduled_time || "").slice(0, 5);
          const key = `${row.id}:${time}`;
          const occurrence = todayOccurrenceMap.get(`${key}:${row.schedule_version ?? 1}`);
          const occurrenceState = String(occurrence?.state || "").toUpperCase();
          const logState = todayLogMap.get(key) || "";
          const storedState = ["TAKEN", "MISSED", "SKIPPED"].includes(occurrenceState) ? occurrenceState : logState;
          const scheduledAt = resolveLocalOccurrence(today, time, zone).getTime();
          const snoozeUntil = safeIsoDateTime(occurrence?.snooze_until);
          if (!occurrence && !logState && row.schedule_effective_at &&
              scheduledAt < new Date(safeIsoDateTime(row.schedule_effective_at) || "").getTime()) return null;
          let status = ["TAKEN", "MISSED", "SKIPPED"].includes(storedState) ? storedState
            : nowInstant < scheduledAt ? "UPCOMING"
            : nowInstant >= effectiveDoseDeadline(new Date(scheduledAt), snoozeUntil) ? "MISSED" : "PENDING";
          if (status === "PENDING" && snoozeUntil && Date.parse(snoozeUntil) > nowInstant) status = "SNOOZED";
          return { medicationId: Number(row.id), name: String(row.name || ""), dosage: row.dosage || null,
            instructions: row.instructions || null, scheduledTime: time, status };
        }).filter((dose): dose is NonNullable<typeof dose> => dose !== null);
        const counts = { taken: 0, skipped: 0, missed: 0 };
        const dailyMap = new Map<string, { taken: number; skipped: number; missed: number }>();
        for (const row of doseRows) {
          const status = String(row.status || "").toUpperCase();
          if (status !== "TAKEN" && status !== "SKIPPED" && status !== "MISSED") continue;
          counts[status.toLowerCase() as "taken" | "skipped" | "missed"]++;
          const day = dailyMap.get(String(row.date)) || { taken: 0, skipped: 0, missed: 0 };
          day[status.toLowerCase() as "taken" | "skipped" | "missed"]++;
          dailyMap.set(String(row.date), day);
        }
        // Match /api/logs/adherence/stats: skipped doses are completed outcomes
        // and reduce the recorded-dose adherence rate; pending doses do not.
        const completed = counts.taken + counts.skipped + counts.missed;
        const scheduled = [...scheduledByDate.values()].reduce((sum, count) => sum + count, 0);
        const daily = [];
        for (let date = from; date <= to; date = addLocalDays(date, 1)) {
          const day = dailyMap.get(date) || { taken: 0, skipped: 0, missed: 0 };
          const dayScheduled = scheduledByDate.get(date) || 0;
          daily.push({ date, scheduled: dayScheduled, ...day,
            pending: Math.max(0, dayScheduled - day.taken - day.skipped - day.missed) });
        }
        const trendGranularity = allTime && dayCount > 366 ? "month" : "day";
        const trend = trendGranularity === "month" ? [...daily.reduce((months, day) => {
          const key = day.date.slice(0, 7);
          const month = months.get(key) || { date: key, scheduled: 0, taken: 0, skipped: 0, missed: 0, pending: 0 };
          for (const field of ["scheduled", "taken", "skipped", "missed", "pending"] as const) month[field] += day[field];
          months.set(key, month);
          return months;
        }, new Map<string, { date: string; scheduled: number; taken: number; skipped: number; missed: number; pending: number }>()).values()] : daily;

        let symptoms: Json[] = [];
        try {
          [symptoms] = await query<Json[]>(env,
            "SELECT symptom,severity,onset_at,notes FROM symptom_entries WHERE user_id=? AND onset_at>=? AND onset_at<? ORDER BY onset_at",
            [actor.id, onsetFromUtc, onsetToUtc]);
        } catch (error) {
          if (!optionalTableMissing(error, "symptom_entries")) throw error;
          dateNotes.push("Symptom records are unavailable because the symptom table is not installed.");
        }

        let waterEntries: Json[] = [];
        let waterGoalMl: number | null = null;
        let waterClinicianLimit = false;
        try {
          const [prefs] = await query<Json[]>(env,
            "SELECT daily_goal_ml,clinician_limit FROM water_intake_preferences WHERE user_id=? LIMIT 1", [actor.id]);
          waterGoalMl = prefs.length ? Number(prefs[0].daily_goal_ml) : null;
          waterClinicianLimit = Number(prefs[0]?.clinician_limit) === 1;
          [waterEntries] = await query<Json[]>(env,
            "SELECT id,amount_ml,DATE_FORMAT(local_date,'%Y-%m-%d') AS local_date,DATE_FORMAT(logged_at,'%Y-%m-%dT%H:%i:%s.%fZ') AS logged_at FROM water_intake_entries WHERE user_id=? AND local_date BETWEEN ? AND ? ORDER BY local_date,logged_at,id",
            [actor.id, from, to]);
        } catch (error) {
          if (!optionalTableMissing(error, "water_intake_entries") && !optionalTableMissing(error, "water_intake_preferences")) throw error;
          dateNotes.push("Water records are unavailable because the water tracker schema is not installed.");
        }
        const waterDaily = new Map<string, number>();
        for (const entry of waterEntries) {
          const date = String(entry.local_date || "");
          waterDaily.set(date, (waterDaily.get(date) || 0) + Number(entry.amount_ml || 0));
        }
        const waterTotalMl = [...waterDaily.values()].reduce((sum, amount) => sum + amount, 0);

        let vitals: Json[] = [];
        try {
          [vitals] = await query<Json[]>(env,
            "SELECT id,bp_systolic,bp_diastolic,blood_sugar,weight,heart_rate,temperature,notes,recorded_at FROM vital_records WHERE user_id=? AND recorded_at>=? AND recorded_at<? ORDER BY recorded_at",
            [actor.id, onsetFromUtc, onsetToUtc]);
        } catch (error) {
          if (!optionalTableMissing(error, "vital_records")) throw error;
          dateNotes.push("Vitals data is unavailable because the vitals table is not installed.");
        }
        let bmi: Json[] = [];
        try {
          [bmi] = await query<Json[]>(env,
            "SELECT id,height,weight,bmi_value,bmi_category,created_at FROM bmi_records WHERE user_id=? AND created_at>=? AND created_at<? ORDER BY created_at",
            [actor.id, onsetFromUtc, onsetToUtc]);
        } catch (error) {
          if (!optionalTableMissing(error, "bmi_records")) throw error;
          dateNotes.push("BMI data is unavailable because the BMI table is not installed.");
        }

        const dob = safeIsoDate(actor.dob);
        const reportToday = zonedParts(Date.now(), zone).date;
        let patientAge: number | null = null;
        if (dob && dob <= reportToday) {
          const birth = dob.split("-").map(Number);
          const current = reportToday.split("-").map(Number);
          patientAge = current[0] - birth[0] - (current[1] < birth[1] || (current[1] === birth[1] && current[2] < birth[2]) ? 1 : 0);
        }

        return json({
          patientName: actor.name || null,
          patientAge,
          generatedAtUtc: new Date().toISOString(),
          from,
          to,
          todayDate: today,
          todayTimeZone: zone,
          todayMedicines,
          medications: medications.map(medication => ({ ...medication, schedule: medication.times })),
          doseSummary: {
            scheduled, taken: counts.taken, skipped: counts.skipped, missed: counts.missed,
            pending: Math.max(0, scheduled - completed),
            adherencePercentage: completed ? Math.round((counts.taken * 1000) / completed) / 10 : 0
          },
          dailyTrend: trend,
          trendGranularity,
          doseHistory: doseRows.map(row => ({
            date: String(row.date || ""),
            time: String(row.time || ""),
            medicationName: row.medicineName || "Medication",
            dosage: row.dosage || null,
            status: String(row.status || "").toUpperCase()
          })),
          symptoms: symptoms.map(row => ({ symptom: String(row.symptom || ""), severity: row.severity == null ? null : Number(row.severity),
            onsetAt: safeIsoDateTime(row.onset_at), notes: row.notes || null })),
          water: {
            goalMl: waterGoalMl,
            clinicianLimit: waterClinicianLimit,
            totalMl: waterTotalMl,
            daysGoalReached: waterGoalMl ? [...waterDaily.values()].filter(amount => amount >= waterGoalMl).length : null,
            daily: [...waterDaily].map(([date, amountMl]) => ({ date, amountMl,
              goalPercentage: waterGoalMl ? Math.round(amountMl * 1000 / waterGoalMl) / 10 : null })),
            entries: waterEntries.map(row => ({ date: String(row.local_date || ""), amountMl: Number(row.amount_ml || 0), loggedAt: String(row.logged_at || "") }))
          },
          vitals: vitals.map(row => ({
            recordedAt: safeIsoDateTime(row.recorded_at),
            bpSystolic: row.bp_systolic == null ? null : Number(row.bp_systolic),
            bpDiastolic: row.bp_diastolic == null ? null : Number(row.bp_diastolic),
            bloodSugar: row.blood_sugar == null ? null : Number(row.blood_sugar),
            weightKg: row.weight == null ? null : Number(row.weight),
            heartRate: row.heart_rate == null ? null : Number(row.heart_rate),
            temperatureC: row.temperature == null ? null : Number(row.temperature), notes: row.notes || null
          })),
          bmi: bmi.map(row => ({
            recordedAt: safeIsoDateTime(row.created_at),
            bmi: row.bmi_value == null ? null : Number(row.bmi_value),
            category: row.bmi_category || null,
            heightCm: row.height == null ? null : Number(row.height),
            weightKg: row.weight == null ? null : Number(row.weight)
          })),
          dataNotes: dateNotes,
          disclaimer: "This report summarizes information recorded by the user in DoseBuddy. It is intended to support discussions with healthcare professionals and is not a medical diagnosis."
        });
      }

      // ── Debug / AI ──────────────────────────────────────────────────────
      if (path === "/api/debug/db" && request.method === "GET") {
        const [probe] = await query<Json[]>(env, "SELECT 1 AS connected");
        return probe[0]?.connected === 1 ? json({ database: "connected" }) : json({ message: "Database connection check failed" }, 503);
      }

      if (path === "/api/medicine/ai-info" && request.method === "GET") {
        const nameParam = url.searchParams.get("name") || "";
        const userIdParam = url.searchParams.get("userId");
        if (userIdParam && !nameParam.includes("insights") && !nameParam.includes("You are")) {
          try {
            await query(env, "INSERT INTO activities (user_id,type,message,created_at) VALUES (?,'AI_MEDICINE_INFO',?,NOW())", [
              Number(userIdParam),
              `Searched medicine information: ${nameParam.slice(0, 100)}`
            ]);
          } catch {
            // Non-fatal
          }
        }
        const prompt = nameParam.length > 50 || nameParam.includes("insights") || nameParam.includes("You are")
          ? nameParam
          : `Provide concise medication information, uses, common side effects, and safety guidance for: ${nameParam}`;
        return await callAi(env, prompt);
      }

      if (path === "/api/medicine/symptom-check" && request.method === "POST") {
        const { body: b } = await requestBody(request);
        const symptoms = String(b.symptoms ?? "");
        const userId = b.userId;
        if (userId) {
          try {
            await query(env, "INSERT INTO activities (user_id,type,message,created_at) VALUES (?,'SYMPTOM_CHECK',?,NOW())", [
              Number(userId),
              `Performed symptom check: ${symptoms.slice(0, 50)}...`
            ]);
          } catch {
            // Non-fatal
          }
        }
        return await callAi(env, `Give safe, non-diagnostic guidance for these symptoms: ${symptoms}`);
      }

      if (path === "/api/ai/conversations" && request.method === "GET") {
        try {
          const [rows] = await query<any[]>(
            env,
            "SELECT c.id, c.title, c.active_topic, c.summary, c.created_at, c.updated_at, " +
            "COUNT(m.id) as message_count " +
            "FROM ai_conversations c " +
            "LEFT JOIN ai_messages m ON m.conversation_id = c.id " +
            "WHERE c.user_id = ? " +
            "GROUP BY c.id, c.title, c.active_topic, c.summary, c.created_at, c.updated_at " +
            "ORDER BY c.updated_at DESC " +
            "LIMIT 50",
            [actor.id]
          );
          return json({ success: true, conversations: rows || [] });
        } catch (error: any) {
          if (optionalTableMissing(error, "ai_conversations") || optionalTableMissing(error, "ai_messages")) {
            return json({ success: true, conversations: [] });
          }
          console.error("[AI Conversations] GET failed", error instanceof Error ? error.name : "unknown");
          return json({ success: false, error: "Failed to load conversations" }, 500);
        }
      }

      const convDetailMatch = path.match(/^\/api\/ai\/conversations\/([^/]+)$/);
      if (convDetailMatch && request.method === "GET") {
        const convId = decodeURIComponent(convDetailMatch[1]);
        try {
          const [convRows] = await query<any[]>(
            env,
            "SELECT id, user_id, title, active_topic, summary, created_at, updated_at FROM ai_conversations WHERE id = ?",
            [convId]
          );
          if (!convRows || convRows.length === 0) {
            return json({ success: false, error: "Conversation not found" }, 404);
          }
          const conv = convRows[0];
          if (Number(conv.user_id) !== Number(actor.id)) {
            return json({ success: false, error: "Conversation not found" }, 404);
          }

          const [messages] = await query<any[]>(
            env,
            "SELECT id, role, content, intent, active_topic, created_at FROM ai_messages WHERE conversation_id = ? ORDER BY created_at ASC, id ASC",
            [convId]
          );

          return json({
            success: true,
            conversation: {
              ...conv,
              messages: messages || []
            }
          });
        } catch (error: any) {
          if (optionalTableMissing(error, "ai_conversations") || optionalTableMissing(error, "ai_messages")) {
            return json({ success: false, error: "Conversation not found" }, 404);
          }
          console.error("[AI Conversation] Detail failed", error instanceof Error ? error.name : "unknown");
          return json({ success: false, error: "Failed to load conversation details" }, 500);
        }
      }

      if (convDetailMatch && request.method === "DELETE") {
        const convId = decodeURIComponent(convDetailMatch[1]);
        try {
          const [convRows] = await query<any[]>(
            env,
            "SELECT id, user_id FROM ai_conversations WHERE id = ?",
            [convId]
          );
          if (convRows && convRows.length > 0) {
            if (Number(convRows[0].user_id) !== Number(actor.id)) {
              return json({ success: false, error: "Unauthorized" }, 403);
            }
            try {
              await query(env, "DELETE FROM ai_messages WHERE conversation_id = ? AND user_id = ?", [convId, actor.id]);
            } catch (msgErr) {
              if (!optionalTableMissing(msgErr, "ai_messages")) {
                console.warn("[AI Conversation] DELETE messages failed", msgErr instanceof Error ? msgErr.name : "unknown");
              }
            }
            await query(env, "DELETE FROM ai_conversations WHERE id = ? AND user_id = ?", [convId, actor.id]);
          } else {
            // Idempotent: safe to report deleted if already absent
            try {
              await query(env, "DELETE FROM ai_messages WHERE conversation_id = ? AND user_id = ?", [convId, actor.id]);
            } catch {}
          }
          return json({ success: true, message: "Conversation deleted" });
        } catch (error: any) {
          if (optionalTableMissing(error, "ai_conversations") || optionalTableMissing(error, "ai_messages")) {
            return json({ success: true, message: "Conversation deleted" });
          }
          console.error("[AI Conversation] DELETE failed", error instanceof Error ? error.name : "unknown");
          return json({ success: false, error: "Failed to delete conversation" }, 500);
        }
      }

      if (path === "/api/ai/chat" && request.method === "POST") {
        const { body: b } = await requestBody(request);
        const message = String(b.message ?? "").trim();
        const incomingConvId = String(b.conversationId ?? "").trim();
        const conversationId = incomingConvId || ("chat_" + Date.now() + "_" + Math.random().toString(36).substring(2, 9));
        const conversationState = b.conversationState || {};
        const isOptionSelection = b.isOptionSelection === true;
        const history: Array<{ role: string; content: string }> = Array.isArray(b.history)
          ? b.history
          : (Array.isArray(conversationState.history) ? conversationState.history : []);
        
        if (!message) {
          return json({ success: false, error: "Message is required" }, 400);
        }

        try {
          // Get user's current medications for context
          const today = new Date().toISOString().split("T")[0];
          const [userMedications] = await query<Json[]>(
            env,
            "SELECT m.*,JSON_ARRAYAGG(JSON_OBJECT('id',mt.id,'timeOfDay',TIME_FORMAT(mt.time_of_day,'%H:%i:%s'))) times FROM medications m LEFT JOIN medication_times mt ON mt.medication_id=m.id WHERE m.user_id=? AND m.start_date<=? AND m.end_date>=? GROUP BY m.id",
            [actor.id, today, today]
          );

          let effectiveHistory = history;
          if (incomingConvId) {
            try {
              const [convRows] = await query<any[]>(
                env,
                "SELECT id, active_topic, summary FROM ai_conversations WHERE id = ? AND user_id = ?",
                [incomingConvId, actor.id]
              );
              if (convRows && convRows.length > 0) {
                const serverTopic = convRows[0].active_topic;
                const serverSummary = convRows[0].summary;
                if (serverTopic && !conversationState.lastMedicineName && !conversationState.activeTopic) {
                  conversationState.lastMedicineName = serverTopic;
                  conversationState.activeTopic = serverTopic;
                }
                if (serverSummary && !conversationState.summary) {
                  conversationState.summary = serverSummary;
                }
              }
              const [msgRows] = await query<any[]>(
                env,
                "SELECT role, content FROM ai_messages WHERE conversation_id = ? AND user_id = ? ORDER BY created_at ASC, id ASC LIMIT 50",
                [incomingConvId, actor.id]
              );
              if (msgRows && msgRows.length > 0) {
                effectiveHistory = msgRows.map(m => ({ role: m.role, content: m.content }));
              }
            } catch {
              // Fallback to client history if database query fails or tables missing
            }
          }

          const chatResponse = await processUnifiedChat(env, message, conversationId, conversationState, actor, userMedications, isOptionSelection, effectiveHistory);
          chatResponse.conversationId = conversationId;
          if (actor.role?.toUpperCase() === "PATIENT" && chatResponse.riskSignal?.level === "POSSIBLE_EMERGENCY" && chatResponse.riskSignal?.source === "RULES") {
            // The server's structured, conservative risk signal is the only
            // trigger. Client text, AI prose, and client-supplied risk flags
            // cannot create an emergency event.
            try {
              const db = await getDbConnection(env);
              try {
                const requestId = await emergencyRequestIdForConversation(actor.id, conversationId);
                const created = await createEmergencyEvent(db, actor.id, requestId, "AI", Boolean(b.emergencyLocation));
                if (created.event) {
                  if (b.emergencyLocation) await updateEmergencyLocation(db, created.event.id, actor.id, b.emergencyLocation);
                  chatResponse.emergencyAlert = await dispatchEmergencyEvent(db, { eventId: created.event.id,
                    patientId: actor.id, patientName: actor.name || "A linked person", frontendOrigin: DEFAULT_FRONTEND_ORIGIN,
                    config: () => vapidConfig(env),
                    push: (subscription, payload, config) => (env.TEST_PUSH_SENDER ?? sendWebPush)(subscription, payload, config,
                      (input, init) => fetch(input, { ...init, signal: AbortSignal.timeout(5000) })),
                    email: message => env.TEST_DB_FACTORY
                      ? env.TEST_EMERGENCY_EMAIL_SENDER ? env.TEST_EMERGENCY_EMAIL_SENDER(message) : Promise.reject(new Error("Test email sender missing"))
                      : sendEmail(env, message) });
                } else chatResponse.emergencyAlert = { status: "DISABLED", acceptedSubscriptions: 0 };
              } finally { await db.end(); }
            } catch (alertError) {
              console.warn("[Emergency] Automatic caregiver alert unavailable", alertError instanceof Error ? alertError.message : "unknown");
              chatResponse.emergencyAlert = { status: optionalTableMissing(alertError, "emergency_sharing_settings") ||
                optionalTableMissing(alertError, "emergency_events") || optionalTableMissing(alertError, "emergency_delivery_attempts")
                ? "UNAVAILABLE" : "FAILED", acceptedSubscriptions: 0 };
            }
          }
          
          // Log activity based on intent
          const intent = chatResponse.intent || "GENERAL";
          const activityType = getActivityType(intent);
          try {
            await query(env, "INSERT INTO activities (user_id,type,message,created_at) VALUES (?,?,?,NOW())", [
              actor.id,
              activityType,
              `AI Chat: ${message.length > 100 ? message.substring(0, 100) + "..." : message}`
            ]);
          } catch {
            // Activity logging failure is non-fatal
          }

          // Persist conversation and messages to database if tables exist (with optionalTableMissing fallback)
          try {
            const activeTopic = chatResponse.medicineName || conversationState.lastMedicineName || conversationState.activeTopic || null;
            const title = message.length > 40 ? message.substring(0, 37) + "..." : message;

            await query(
              env,
              "INSERT INTO ai_conversations (id, user_id, title, active_topic, summary, created_at, updated_at) " +
              "VALUES (?, ?, ?, ?, ?, NOW(), NOW()) " +
              "ON DUPLICATE KEY UPDATE " +
              "active_topic = COALESCE(?, active_topic), " +
              "summary = COALESCE(?, summary), " +
              "updated_at = NOW()",
              [conversationId, actor.id, title, activeTopic, conversationState.summary || null, activeTopic, conversationState.summary || null]
            );

            await query(
              env,
              "INSERT INTO ai_messages (conversation_id, user_id, role, content, intent, active_topic, created_at) VALUES (?, ?, ?, ?, ?, ?, NOW())",
              [conversationId, actor.id, "user", message, intent, activeTopic]
            );

            if (chatResponse.message) {
              await query(
                env,
                "INSERT INTO ai_messages (conversation_id, user_id, role, content, intent, active_topic, created_at) VALUES (?, ?, ?, ?, ?, ?, NOW())",
                [conversationId, actor.id, "assistant", chatResponse.message, intent, activeTopic]
              );
            }
          } catch (dbErr: any) {
            if (!optionalTableMissing(dbErr, "ai_conversations") && !optionalTableMissing(dbErr, "ai_messages")) {
              const dbCode = dbErr && typeof dbErr === "object" && "code" in dbErr ? String(dbErr.code) : "unknown";
              console.warn("[AI Chat] Non-fatal DB persistence failure", dbCode);
            }
          }
          
          return json({ success: true, ...chatResponse });
        } catch (error: any) {
          console.error("[AI Chat] Processing failed", error instanceof Error ? error.name : "unknown");
          return json({ success: false, error: "AI service temporarily unavailable. Please try again later." });
        }
      }

      if ((path === "/api/prescription/upload" || path === "/api/prescriptions/upload" || path === "/api/prescription/upload/") && request.method === "POST") {
        const itemsToProcess: Array<{ base64: string; mimeType: string; textContent: string }> = [];

        const contentType = request.headers.get("content-type") || "";
        if (contentType.includes("multipart/form-data")) {
          const formData = await request.formData();
          const files: File[] = [];

          const filesList = formData.getAll("files");
          if (filesList && filesList.length > 0) {
            for (const f of filesList) {
              if (f && typeof f !== "string") files.push(f as File);
            }
          }
          const singleFile = formData.get("file");
          if (files.length === 0 && singleFile && typeof singleFile !== "string") {
            files.push(singleFile as File);
          }

          if (files.length === 0) {
            return json({ message: "No file uploaded" }, 400);
          }

          for (const fileObj of files) {
            const mimeType = fileObj.type || "image/jpeg";
            const buffer = await fileObj.arrayBuffer();
            if (mimeType.startsWith("text/")) {
              const textContent = new TextDecoder().decode(buffer);
              itemsToProcess.push({ base64: "", mimeType, textContent });
            } else {
              const base64 = bufferToBase64(buffer);
              itemsToProcess.push({ base64, mimeType, textContent: "" });
            }
          }
        } else if (contentType.includes("application/json")) {
          const { body: b } = await requestBody(request);
          if (Array.isArray(b.images) && b.images.length > 0) {
            for (const img of b.images) {
              let b64 = String(img.base64 || img.image || "");
              let mime = String(img.mimeType || "image/jpeg");
              if (b64.includes(",")) {
                const parts = b64.split(",");
                const match = parts[0].match(/:(.*?);/);
                if (match) mime = match[1];
                b64 = parts[1];
              }
              const txt = String(img.text || "");
              if (b64 || txt) {
                itemsToProcess.push({ base64: b64, mimeType: mime, textContent: txt });
              }
            }
          } else {
            let b64 = String(b.image || b.base64 || "");
            let mime = String(b.mimeType || "image/jpeg");
            if (b64.includes(",")) {
              const parts = b64.split(",");
              const match = parts[0].match(/:(.*?);/);
              if (match) mime = match[1];
              b64 = parts[1];
            }
            const txt = String(b.text || "");
            if (b64 || txt) {
              itemsToProcess.push({ base64: b64, mimeType: mime, textContent: txt });
            }
          }
        } else {
          return json({ message: "Unsupported content type" }, 400);
        }

        if (itemsToProcess.length === 0) {
          return json({ message: "No image or text data provided for extraction" }, 400);
        }

        console.log(`[Prescription] Processing ${itemsToProcess.length} item(s): ${itemsToProcess.map(i => `${i.mimeType}/${i.base64 ? Math.round(i.base64.length * 0.75 / 1024) + "KB" : "text:" + i.textContent.length + "ch"}`).join(", ")}`);

        const mergedResult = await parsePrescriptionBatchWithAi(env, itemsToProcess);
        return json(mergedResult);
      }

      // ── Medications ─────────────────────────────────────────────────────
      if (path === "/api/medications/add" && request.method === "POST") {
        const { body, error: bodyError } = await requestBody(request);
        if (bodyError) return json({ message: bodyError }, 400);
        const parsed = medicationCreatePayload(body);
        if (parsed.error) return json({ message: parsed.error }, 400);
        const b = parsed.value!;
        const tracking = parseTrackingInput(body, b.dosage, b.startDate, b.endDate, b.times);
        if (tracking.error) return json({ message: tracking.error }, 400);
        let db: any = null;
        try {
          db = await getDbConnection(env);
          await db.beginTransaction();
          let r: { insertId: number };
          try {
            [r] = await query<{ insertId: number }>(
              db,
              "INSERT INTO medications (user_id,name,dosage,instructions,start_date,end_date,active,schedule_version) VALUES (?,?,?,?,?,?,1,1)",
              [actor.id, b.name, b.dosage, b.instructions, b.startDate, b.endDate]
            );
          } catch (error) {
            if (!medicationSchemaNotReady(error)) throw error;
            await db.rollback();
            await db.beginTransaction();
            [r] = await query<{ insertId: number }>(
              db,
              "INSERT INTO medications (user_id,name,dosage,instructions,start_date,end_date) VALUES (?,?,?,?,?,?)",
              [actor.id, b.name, b.dosage, b.instructions, b.startDate, b.endDate]
            );
          }

          await query(db,
            `INSERT INTO medication_times (medication_id,time_of_day) VALUES ${b.times.map(() => "(?,?)").join(",")}`,
            b.times.flatMap(time => [r.insertId, time]));
          // Plain medicines have no stock/course row and never depend on the
          // optional stock migration. A requested course or stock is atomic.
          if (tracking.value!.enabled || tracking.value!.courseEndDate) {
            await insertTracking(db, actor.id, r.insertId, tracking.value!);
            await query(db, "SELECT id FROM medicine_refill_reminders LIMIT 0");
          }

          await query(
            db,
            "INSERT INTO activities (user_id,type,message,related_entity_type,related_entity_id,created_at) VALUES (?,?,?,?,?,UTC_TIMESTAMP())",
            [actor.id, "MEDICINE_ADDED", `Added new medication: ${b.name} (${b.dosage})`, "MEDICATION", r.insertId]
          );
          await db.commit();

          return plain("Medication added");
        } catch (error) {
          if (db) await db.rollback();
          if (optionalTableMissing(error, "medicine_tracking") || optionalTableMissing(error, "medicine_stock_transactions") || optionalTableMissing(error, "medicine_refill_reminders"))
            return json({ message: "Medicine stock migration is required before stock or course reminders can be saved" }, 503);
          if (medicationSchemaNotReady(error)) {
            console.error("[Medication Add] Medication schema is missing notification-era columns");
            return json({ message: "Medication schema is not ready. Please contact support." }, 503);
          }
          throw error;
        } finally {
          if (db) {
            try {
              await db.end();
            } catch (closeErr) {
              console.error("Failed to close DB connection:", closeErr);
            }
          }
        }
      }

      const medsId = path.match(/^\/api\/medications\/today\/(\d+)$/),
        medsEmail = path.match(/^\/api\/medications\/today-by-email\/(.+)$/);
      if ((medsId || medsEmail) && request.method === "GET") {
        const target = medsId
          ? await getUser(env, Number(medsId[1]))
          : (await query<User[]>(env, "SELECT * FROM users WHERE email=? LIMIT 1", [decodeURIComponent(medsEmail![1]).toLowerCase()]))[0][0];
        if (!target) return plain(medsId ? "User not found" : "Patient not found", 400);
        if (!await accessible(env, actor, target, "viewMedicationSchedule")) return plain("Access denied", 403);
        const reqDate = url.searchParams.get("date");
        if (reqDate !== null && !/^\d{4}-\d{2}-\d{2}$/.test(reqDate)) return json({ message: "date must be in YYYY-MM-DD format" }, 400);
        const targetZone = canonicalTimeZone(target.time_zone);
        // Honor the client-provided ?date=; only derive from the stored zone when no date is sent.
        // A missing/invalid time zone must NOT hide the medication list (it stays available for scheduling).
        const medsDateStr = reqDate ?? (targetZone ? zonedParts(Date.now(), targetZone).date : new Date().toISOString().slice(0, 10));
        let rows: Json[];
        try {
          [rows] = await query<Json[]>(
            env,
            "SELECT m.*,(SELECT MAX(a.created_at) FROM activities a WHERE a.user_id=m.user_id AND a.related_entity_type='MEDICATION' AND a.related_entity_id=m.id AND a.type IN ('MEDICINE_ADDED','MEDICINE_RESCHEDULED')) AS schedule_effective_at,JSON_ARRAYAGG(JSON_OBJECT('id',mt.id,'timeOfDay',TIME_FORMAT(mt.time_of_day,'%H:%i:%s'))) times FROM medications m LEFT JOIN medication_times mt ON mt.medication_id=m.id WHERE m.user_id=? AND m.active=1 AND m.start_date<=? AND m.end_date>=? GROUP BY m.id",
            [target.id, medsDateStr, medsDateStr]
          );
        } catch (error) {
          // Older production schemas predate the additive `active` flag. The
          // create route already supports that schema; list reads must as well
          // or a successful save is followed by a dashboard 500. Legacy rows
          // have no soft-delete flag, so include their date-matching records.
          if (!medicationSchemaNotReady(error)) throw error;
          [rows] = await query<Json[]>(
            env,
            "SELECT m.*,(SELECT MAX(a.created_at) FROM activities a WHERE a.user_id=m.user_id AND a.related_entity_type='MEDICATION' AND a.related_entity_id=m.id AND a.type IN ('MEDICINE_ADDED','MEDICINE_RESCHEDULED')) AS schedule_effective_at,JSON_ARRAYAGG(JSON_OBJECT('id',mt.id,'timeOfDay',TIME_FORMAT(mt.time_of_day,'%H:%i:%s'))) times FROM medications m LEFT JOIN medication_times mt ON mt.medication_id=m.id WHERE m.user_id=? AND m.start_date<=? AND m.end_date>=? GROUP BY m.id",
            [target.id, medsDateStr, medsDateStr]
          );
        }
        return json(
          rows.map(x => {
            let times = x.times;
            if (typeof times === "string") {
              try { times = JSON.parse(times); } catch { times = []; }
            } else if (times && typeof times === "object") {
              if (Array.isArray(times)) {
                // array
              } else if ((times as any).data && Array.isArray((times as any).data)) {
                try {
                  times = JSON.parse(new TextDecoder().decode(new Uint8Array((times as any).data)));
                } catch {
                  times = [];
                }
              }
            }
            if (!Array.isArray(times)) times = [];
            times = times.filter((t: any) => t && (t.timeOfDay != null || t.time != null));

            const sDate = safeIsoDate(x.start_date);
            const eDate = safeIsoDate(x.end_date);

            return {
              ...x,
              startDate: sDate,
              endDate: eDate,
              scheduleVersion: Number(x.schedule_version ?? 0),
              scheduleEffectiveAt: x.schedule_effective_at instanceof Date ? x.schedule_effective_at.toISOString() : x.schedule_effective_at,
              times
            };
          })
        );
      }

      const del = path.match(/^\/api\/medications\/(\d+)$/);
      if (path === "/api/refill-reminders" && request.method === "GET") {
        if (actor.role?.toUpperCase() !== "PATIENT") return json({ message: "Patient account required" }, 403);
        const zone = canonicalTimeZone(actor.time_zone);
        if (!zone) return json({ message: "Set a valid time zone in your profile to calculate refill reminders" }, 409);
        const db = await getDbConnection(env);
        try {
          const reminders = await transact(db, () => dueRefillReminders(db, actor.id, zone));
          return json({ reminders });
        } catch (error) {
          if (optionalTableMissing(error, "medicine_tracking") || optionalTableMissing(error, "medicine_refill_reminders"))
            return json({ code: "STOCK_SCHEMA_UNAVAILABLE", message: "Medicine stock migration is required before refill reminders are available" }, 503);
          throw error;
        } finally { await db.end(); }
      }

      const dismissRefill = path.match(/^\/api\/refill-reminders\/(\d+)\/dismiss$/);
      if (dismissRefill && request.method === "POST") {
        try {
          const [result] = await query<Json>(env,
            "UPDATE medicine_refill_reminders SET dismissed_at=COALESCE(dismissed_at,UTC_TIMESTAMP(3)) WHERE id=? AND user_id=? AND superseded_at IS NULL",
            [Number(dismissRefill[1]), actor.id]);
          return Number(result.affectedRows) ? json({ dismissed: true }) : json({ message: "Reminder not found" }, 404);
        } catch (error) {
          if (optionalTableMissing(error, "medicine_refill_reminders"))
            return json({ code: "STOCK_SCHEMA_UNAVAILABLE", message: "Medicine stock migration is required before refill reminders are available" }, 503);
          throw error;
        }
      }

      const medicineStock = path.match(/^\/api\/medications\/(\d+)\/stock$/);
      if (medicineStock && request.method === "GET") {
        const [rows] = await query<Json[]>(env, `SELECT m.id,m.name,m.dosage,
          DATE_FORMAT(m.start_date,'%Y-%m-%d') AS schedule_start,
          DATE_FORMAT(m.end_date,'%Y-%m-%d') AS schedule_end,m.active,
          t.stock_enabled,t.quantity,t.unit,t.quantity_per_dose,t.low_threshold,
          DATE_FORMAT(t.course_end_date,'%Y-%m-%d') AS course_end_text,t.duration_days,t.refill_instructions
          FROM medications m LEFT JOIN medicine_tracking t ON t.medication_id=m.id AND t.user_id=m.user_id
          WHERE m.id=? AND m.user_id=?`, [Number(medicineStock[1]), actor.id]);
        if (!rows.length) return json({ message: "Medicine not found" }, 404);
        const med = rows[0];
        const [transactions] = await query<Json[]>(env, `SELECT id,kind,delta,resulting_quantity,
          DATE_FORMAT(local_date,'%Y-%m-%d') AS localDate,reason,created_at AS createdAt
          FROM medicine_stock_transactions WHERE medication_id=? AND user_id=? ORDER BY id DESC LIMIT 25`,
          [Number(medicineStock[1]), actor.id]);
        return json({ medicine: { id: med.id, name: med.name, dosage: med.dosage,
          startDate: med.schedule_start, endDate: med.schedule_end, active: Boolean(med.active),
          stockEnabled: Boolean(med.stock_enabled), quantity: med.quantity == null ? null : Number(med.quantity),
          unit: med.unit, quantityPerDose: med.quantity_per_dose == null ? null : Number(med.quantity_per_dose),
          lowThreshold: med.low_threshold == null ? null : Number(med.low_threshold),
          courseEndDate: med.course_end_text, durationDays: med.duration_days,
          refillInstructions: med.refill_instructions }, transactions });
      }

      const stockWrite = path.match(/^\/api\/medications\/(\d+)\/(refills|stock-adjustments)$/);
      if (stockWrite && request.method === "POST") {
        if (actor.role?.toUpperCase() !== "PATIENT") return json({ message: "Patient account required" }, 403);
        const { body, error } = await requestBody(request);
        if (error) return json({ message: error }, 400);
        const kind = stockWrite[2] === "refills" ? "REFILL" : "ADJUST";
        const amount = Number(kind === "REFILL" ? body.quantity : body.quantity);
        const localDate = body.date;
        const idempotencyKey = body.idempotencyKey;
        const reason = typeof body.notes === "string" ? body.notes.trim() : "";
        if (!Number.isFinite(amount) || amount < (kind === "REFILL" ? 0.001 : 0) || amount > 100000 ||
            Math.abs(amount * 1000 - Math.round(amount * 1000)) > 1e-7 ||
            !STOCK_UNITS.includes(body.unit) || !calendarDate(localDate) ||
            typeof idempotencyKey !== "string" || !/^[a-zA-Z0-9_-]{8,100}$/.test(idempotencyKey) ||
            reason.length > 500 || (kind === "ADJUST" && !reason))
          return json({ message: "Enter a valid quantity, unit, date, reason and request key" }, 400);
        const db = await getDbConnection(env);
        try {
          const [owned] = await query<Json[]>(db, "SELECT id FROM medications WHERE id=? AND user_id=?", [Number(stockWrite[1]), actor.id]);
          if (!owned.length) return json({ message: "Medicine not found" }, 404);
          const result = await transact(db, () => changeStock(db, { userId: actor.id, medicationId: Number(stockWrite[1]),
            kind, amount, unit: body.unit, localDate, reason: reason || null, idempotencyKey }));
          return json(result);
        } catch (error) {
          if (error instanceof Error && error.message === "Request key was already used for a different stock update")
            return json({ message: error.message }, 409);
          if (error instanceof Error && /Stock tracking is not enabled|Refill unit must match|Invalid resulting quantity/.test(error.message))
            return json({ message: error.message }, 400);
          if (optionalTableMissing(error, "medicine_tracking")) return json({ message: "Medicine stock migration is required" }, 503);
          throw error;
        } finally { await db.end(); }
      }
      if (del && request.method === "PUT") {
        const { body: b, error: bodyError } = await requestBody(request);
        if (bodyError) return json({ message: bodyError }, 400);
        let db: any = null;
        try {
          db = await getDbConnection(env);
          await db.beginTransaction();
          const [rows] = await query<Json[]>(db, "SELECT * FROM medications WHERE id=? FOR UPDATE", [del[1]]);
          const medication = rows[0];
          if (!medication) { await db.rollback(); return new Response(null, { status: 404, headers: cors }); }
          if (Number(medication.user_id) !== actor.id) { await db.rollback(); return plain("Access denied", 403); }
          await archiveMedicationDoses(db, Number(del[1]), actor.id, canonicalTimeZone(actor.time_zone) || "UTC",
            zonedParts(Date.now(), canonicalTimeZone(actor.time_zone) || "UTC").date);
          const times = Array.isArray(b.times) ? b.times : null;
          await query(db,
            "UPDATE medications SET name=?,dosage=?,instructions=?,start_date=?,end_date=?,active=?,schedule_version=schedule_version+1 WHERE id=?",
            [b.name ?? medication.name, b.dosage ?? medication.dosage, b.instructions ?? medication.instructions,
             b.startDate ?? mysqlDate(medication.start_date), b.endDate ?? mysqlDate(medication.end_date),
             b.active === false ? 0 : Number(medication.active ?? 1), del[1]]);
          if (times) {
            await query(db, "DELETE FROM medication_times WHERE medication_id=?", [del[1]]);
            if (times.length) await query(db,
              `INSERT INTO medication_times (medication_id,time_of_day) VALUES ${times.map(() => "(?,?)").join(",")}`,
              times.flatMap(time => [del[1], time]));
          }
          try {
            await query(db, `UPDATE medicine_tracking SET cycle=cycle+1,
              course_start_date=COALESCE(?,course_start_date),course_end_date=COALESCE(?,course_end_date),
              duration_days=IF(? IS NULL,duration_days,NULL) WHERE medication_id=? AND user_id=?`,
              [b.courseStartDate ?? null, b.courseEndDate ?? null, b.courseEndDate ?? null, del[1], actor.id]);
            await query(db, "UPDATE medicine_refill_reminders SET superseded_at=UTC_TIMESTAMP(3) WHERE medication_id=? AND user_id=? AND superseded_at IS NULL", [del[1], actor.id]);
          } catch (error) {
            if (!optionalTableMissing(error, "medicine_tracking")) throw error;
          }
          await query(db, "INSERT INTO activities (user_id,type,message,related_entity_type,related_entity_id,created_at) VALUES (?,'MEDICINE_RESCHEDULED','Medication schedule updated','MEDICATION',?,UTC_TIMESTAMP())", [actor.id, del[1]]);
          await query(db, "UPDATE push_delivery_attempts SET outcome='OBSOLETE',next_attempt_at=NULL WHERE medication_id=? AND outcome IN ('CLAIMED','RETRY')", [del[1]]);
          await db.commit();
          return plain("Medication updated");
        } catch (error) {
          if (db) await db.rollback();
          if (optionalTableMissing(error, "streak_dose_history")) return json({ message: "Streak history migration is required before editing a medicine" }, 503);
          throw error;
        } finally {
          if (db) await db.end();
        }
      }

      if (del && request.method === "DELETE") {
        let db: any = null;
        try {
          db = await getDbConnection(env);
          await db.beginTransaction();
          const [rows] = await query<Json[]>(db, "SELECT * FROM medications WHERE id=? FOR UPDATE", [del[1]]);
          if (!rows[0]) { await db.rollback(); return new Response(null, { status: 404, headers: cors }); }
          if (Number(rows[0].user_id) !== actor.id) { await db.rollback(); return plain("Access denied", 403); }
          await archiveMedicationDoses(db, Number(del[1]), actor.id, canonicalTimeZone(actor.time_zone) || "UTC",
            zonedParts(Date.now(), canonicalTimeZone(actor.time_zone) || "UTC").date);
          await deleteMedicationAux(db, del[1]);
          await query(db, "DELETE FROM intake_logs WHERE medication_id=?", [del[1]]);
          await query(db, "DELETE FROM medication_times WHERE medication_id=?", [del[1]]);
          await query(db, "DELETE FROM medications WHERE id=?", [del[1]]);
          await db.commit();
          return new Response(null, { status: 204, headers: cors });
        } catch (error) {
          if (db) await db.rollback();
          if (optionalTableMissing(error, "streak_dose_history")) return json({ message: "Streak history migration is required before deleting a medicine" }, 503);
          throw error;
        } finally {
          if (db) {
            try {
              await db.end();
            } catch (closeErr) {
              console.error("Failed to close DB connection:", closeErr);
            }
          }
        }
      }

      // ── Intake Logs ─────────────────────────────────────────────────────
      const logsToday = path.match(/^\/api\/logs\/today\/(\d+)$/);
      if (logsToday && request.method === "GET") {
        let db: any = null;
        try {
          db = await getDbConnection(env);
          const target = await getUser(db, Number(logsToday[1]));
          if (!target) return json({ message: "User not found" }, 400);
          if (!await accessible(db, actor, target, "viewAdherenceHistory")) return json({ message: "Access denied" }, 403);

          const targetZone = canonicalTimeZone(target.time_zone);
          const requestedDate = url.searchParams.get("date");
          if (requestedDate !== null && !/^\d{4}-\d{2}-\d{2}$/.test(requestedDate)) {
            return json({ message: "date must be in YYYY-MM-DD format" }, 400);
          }
          // The dashboard supplies its local calendar date. Honor it so an
          // account without the newer users.time_zone column can still reload
          // adherence rows created by /logs/mark. Older clients may omit date;
          // for those, derive it only from a stored, valid zone.
          const todayStr = requestedDate ?? (targetZone ? zonedParts(Date.now(), targetZone).date : null);
          if (!todayStr) return json({ message: "A date is required when the user's time zone is unavailable" }, 400);

          let meds: Json[];
          try {
            [meds] = await query<Json[]>(
              db,
              `SELECT m.id AS med_id, m.name AS med_name, m.dosage, mt.time_of_day
               FROM medications m JOIN medication_times mt ON mt.medication_id=m.id
               WHERE m.user_id=? AND m.active=1 AND m.start_date<=? AND (m.end_date>=? OR m.end_date IS NULL)`,
              [target.id, todayStr, todayStr]
            );
          } catch (error) {
            // The legacy medication read path already treats a missing `active`
            // column as an installation that predates soft deletion. Apply that
            // same compatibility rule here so a successful mark can be reflected
            // after dashboard reload. Other SQL errors must still fail visibly.
            if (!medicationSchemaNotReady(error)) throw error;
            [meds] = await query<Json[]>(
              db,
              "SELECT m.id AS med_id, m.name AS med_name, m.dosage, mt.time_of_day FROM medications m JOIN medication_times mt ON mt.medication_id=m.id WHERE m.user_id=? AND m.start_date<=? AND (m.end_date>=? OR m.end_date IS NULL)",
              [target.id, todayStr, todayStr]
            );
          }
          // This is a read endpoint. Missed transitions and push delivery are
          // owned by Cron and the explicit idempotent reconciliation endpoint;
          // doing one transaction and provider dispatch per overdue dose here
          // made a dashboard refresh block behind database/network work.
          const [logs] = await query<Json[]>(
            db,
            "SELECT id, medication_id, DATE_FORMAT(date,'%Y-%m-%d') AS date, TIME_FORMAT(time,'%H:%i') AS time, status FROM intake_logs WHERE marker_user_id=? AND date=?",
            [target.id, todayStr]
          );

          const logMap = new Map<string, Json>();
          for (const l of logs) {
            logMap.set(`${l.medication_id}_${l.time}`, l);
          }

          // Build an occurrence map for the same user+date so we can return
          // occurrence_id, occurrence_state, and snooze_until in each dose item.
          // Wrapped in try/catch with optionalTableMissing and columnMissing guards
          // so legacy schemas (without dose_occurrences or without snooze_until)
          // degrade gracefully.
          const occurrenceMap = new Map<string, Json>();
          try {
            let occRows: Json[] | undefined;
            try {
              const [rows] = await query<Json[]>(
                db,
                "SELECT id AS occurrence_id, medication_id, TIME_FORMAT(local_time,'%H:%i') AS local_time, state, snooze_until FROM dose_occurrences WHERE user_id=? AND local_date=?",
                [target.id, todayStr]
              );
              occRows = rows;
            } catch (columnErr) {
              if (!columnMissing(columnErr, "snooze_until")) throw columnErr;
              const [fallbackRows] = await query<Json[]>(
                db,
                "SELECT id AS occurrence_id, medication_id, TIME_FORMAT(local_time,'%H:%i') AS local_time, state FROM dose_occurrences WHERE user_id=? AND local_date=?",
                [target.id, todayStr]
              );
              occRows = fallbackRows;
            }
            if (Array.isArray(occRows)) {
              for (const o of occRows) {
                occurrenceMap.set(`${o.medication_id}_${o.local_time}`, o);
              }
            }
          } catch (occErr) {
            if (!optionalTableMissing(occErr, "dose_occurrences")) throw occErr;
            // Legacy schema: no occurrence data available — occurrenceMap stays empty.
          }

          const doses = meds.map(m => {
            const timeParts = String(m.time_of_day || "00:00").split(":");
            const rawTime = `${timeParts[0].padStart(2, "0")}:${(timeParts[1] || "00").padStart(2, "0")}`;
            const foundLog = logMap.get(`${m.med_id}_${rawTime}`);
            const foundOcc = occurrenceMap.get(`${m.med_id}_${rawTime}`);
            let status = "PENDING";
            let logId = null;

            if (foundLog) {
              status = String(foundLog.status).toUpperCase();
              logId = foundLog.id;
            }

            // occurrence_state from dose_occurrences takes precedence when available
            // because it is the authoritative ledger. Fall back to intake_log status.
            const occurrenceState: string | null = foundOcc ? String(foundOcc.state) : null;
            const snoozeUntil: string | null = safeIsoDateTime(foundOcc?.snooze_until);
            if (occurrenceState && occurrenceState !== "PENDING") status = occurrenceState;

            return {
              id: logId,
              date: todayStr,
              time: rawTime,
              medicationId: m.med_id,
              medicationName: m.med_name,
              dosage: m.dosage,
              status,
              occurrence_id: foundOcc ? Number(foundOcc.occurrence_id) : null,
              occurrence_state: occurrenceState,
              snooze_until: snoozeUntil
            };
          });

          doses.sort((a, b) => a.time.localeCompare(b.time));
          return json(doses);
        } catch (error) {
          console.error(`[Logs Today] Error loading today doses for user ${logsToday[1]}:`, error instanceof Error ? error.message : error);
          return json({ message: "Unable to load scheduled doses" }, 500);
        } finally {
          if (db) {
            try { await db.end(); } catch {}
          }
        }
      }

      // A read-only receipt lets a client resolve a lost mark response without
      // submitting the write again. The intake log is committed in the same
      // transaction as the occurrence and activity.
      if (path === "/api/logs/slot-status" && request.method === "GET") {
        const medicationId = Number(url.searchParams.get("medicationId"));
        const date = url.searchParams.get("date") || "";
        const time = url.searchParams.get("time") || "";
        if (!Number.isSafeInteger(medicationId) || medicationId < 1 ||
            !/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{2}:\d{2}$/.test(time))
          return json({ message: "Invalid dose slot" }, 400);
        const [rows] = await query<Json[]>(env,
          "SELECT status FROM intake_logs WHERE marker_user_id=? AND medication_id=? AND date=? AND time=? LIMIT 1",
          [actor.id, medicationId, date, `${time}:00`]);
        return json({ status: rows[0]?.status || "PENDING" });
      }

      if (path === "/api/logs/mark" && request.method === "POST") {
        const { body: b } = await requestBody(request);
        if (!b.medicationId || !b.date || !b.time) return json({ message: "Missing required fields" }, 400);
        const statusRaw = String(b.status || "TAKEN").toUpperCase();
        if (!["TAKEN", "MISSED", "SKIPPED"].includes(statusRaw)) return json({ message: "Invalid dose status" }, 400);
        const status = statusRaw as "TAKEN" | "MISSED" | "SKIPPED";
        let db: any = null;
        try {
          db = await getDbConnection(env);
          const result = await transact(db, async () => {
            const localTime = String(b.time).substring(0, 5);
            let med: Json | undefined;
            let owner: User | null;
            let occurrenceId: number | null = null;
            let snoozeUntil: string | null = null;
            if (b.occurrenceId !== undefined) {
              const suppliedOccurrenceId = Number(b.occurrenceId);
              if (!Number.isSafeInteger(suppliedOccurrenceId) || suppliedOccurrenceId < 1)
                throw new Error("Invalid dose occurrence");
              // Today's dashboard already loaded this exact occurrence. Reuse
              // that identity and validate ownership, current schedule, slot,
              // and state in one locked read instead of repeating medication,
              // user, and occurrence lookups before the write.
              const [rows] = await query<Json[]>(db,
                `SELECT m.*,u.time_zone,o.id AS occurrence_id,o.snooze_until
                 FROM dose_occurrences o
                 JOIN medications m ON m.id=o.medication_id
                 JOIN users u ON u.id=o.user_id
                 JOIN medication_times mt ON mt.medication_id=m.id AND TIME_FORMAT(mt.time_of_day,'%H:%i')=?
                 WHERE o.id=? AND o.user_id=? AND o.medication_id=? AND o.local_date=?
                   AND TIME_FORMAT(o.local_time,'%H:%i')=? AND o.schedule_version=m.schedule_version
                   AND m.user_id=? AND m.active=1 AND m.start_date<=? AND (m.end_date IS NULL OR m.end_date>=?)
                   AND o.state='PENDING' FOR UPDATE`,
                [localTime, suppliedOccurrenceId, actor.id, Number(b.medicationId), b.date, localTime,
                  actor.id, b.date, b.date]);
              med = rows[0];
              if (!med) throw new Error("Medication or current schedule not found");
              owner = { id: Number(med.user_id), time_zone: med.time_zone } as User;
              occurrenceId = Number(med.occurrence_id);
              snoozeUntil = safeIsoDateTime(med.snooze_until);
            } else {
              // Compatibility for older clients and schemas that do not yet
              // return occurrence_id from today's-dose reads.
              med = await findActiveScheduledMedication(db, b.medicationId, b.date, localTime);
              if (!med) throw new Error("Medication or current schedule not found");
              owner = await getUser(db, Number(med.user_id));
              if (!owner || owner.id !== actor.id) throw new Error("Access denied");
            }
            // The zone is used only to compute the occurrence's scheduled_at_utc
            // for the notification ledger. A deployment whose schema predates the
            // users.time_zone column (or a user who never set one) must still be
            // able to record adherence: fall back to UTC for the occurrence
            // timestamp rather than failing the whole mark. Server notification
            // scheduling is already unavailable on such a schema, so this does
            // not affect notification correctness.
            const zone = canonicalTimeZone(owner.time_zone) ?? "UTC";
            const scheduledInstant = resolveLocalOccurrence(b.date, localTime, zone);
            if (occurrenceId === null) {
              try {
                const [saved] = await query<Json[]>(db,
                  "SELECT snooze_until FROM dose_occurrences WHERE medication_id=? AND schedule_version=? AND local_date=? AND TIME_FORMAT(local_time,'%H:%i')=? LIMIT 1 FOR UPDATE",
                  [med.id, med.schedule_version ?? 1, b.date, localTime]);
                snoozeUntil = safeIsoDateTime(saved?.[0]?.snooze_until);
              } catch (error) {
                if (!optionalTableMissing(error, "dose_occurrences") && !columnMissing(error, "snooze_until")) throw error;
              }
            }
            const expired = doseDeadlineReached(scheduledInstant, Date.now(), snoozeUntil);
            if (status === "TAKEN" && Date.now() < scheduledInstant.getTime()) throw new Error("Dose not yet due");
            if (expired && status !== "MISSED") throw new Error("Dose deadline passed");
            if (!expired && status === "MISSED") throw new Error("Dose deadline has not passed");
            const [existingLogs] = await query<Json[]>(db,
              "SELECT id,status FROM intake_logs WHERE marker_user_id=? AND medication_id=? AND date=? AND TIME_FORMAT(time,'%H:%i')=? FOR UPDATE",
              [med.user_id, med.id, b.date, localTime]);
            if (existingLogs.some(row => ["TAKEN", "MISSED", "SKIPPED"].includes(String(row.status || "").toUpperCase()))) {
              throw new Error("Dose already final");
            }
            // dose_occurrences is the authoritative dose-state ledger for the
            // notification system. On a legacy deployment that never ran
            // database-migrations.sql the table is absent — and so is server
            // notification scheduling — so recording adherence in intake_logs
            // alone (the pre-notification behavior) is safe and correct. We fall
            // back ONLY when the error confirms dose_occurrences is missing; any
            // other failure propagates and rolls the transaction back.
            let changed = true;
            if (occurrenceId === null) {
              try {
                occurrenceId = await upsertOccurrence(db, {
                  medicationId: Number(med.id), userId: Number(med.user_id), scheduleVersion: Number(med.schedule_version ?? 1),
                  localDate: b.date, localTime, scheduledAtUtc: mysqlDateTime(scheduledInstant)
                });
              } catch (occErr) {
                if (!optionalTableMissing(occErr, "dose_occurrences")) throw occErr;
              }
            }
            try {
              if (occurrenceId !== null) {
                if (status === "TAKEN") {
                  changed = await markOccurrenceTaken(db, occurrenceId);
                } else if (status === "SKIPPED") {
                  changed = await markOccurrenceSkipped(db, occurrenceId);
                } else {
                  changed = await markOccurrenceMissed(db, occurrenceId);
                }
              }
            } catch (occErr) {
              if (!optionalTableMissing(occErr, "dose_occurrences")) throw occErr;
              occurrenceId = null;
            }
            if (!changed) throw new Error("Dose already final");
            if (status === "TAKEN" && occurrenceId !== null) {
              try { await deductTakenStock(db, owner.id, Number(med.id), occurrenceId, localTime); }
              catch (error) {
                if (!optionalTableMissing(error, "medicine_tracking")) throw error;
              }
            }
            const logResult = await upsertIntakeLog(db, {
              occurrenceId,
              userId: Number(med.user_id),
              medicationId: Number(med.id),
              date: b.date,
              time: localTime,
              scheduledAt: mysqlDateTime(scheduledInstant),
              status
            }, existingLogs[0] ? Number(existingLogs[0].id) : null);
            if (changed) {
              const activityMsg = status === "TAKEN"
                ? `Took ${med.name} (${med.dosage}) at ${localTime}`
                : status === "SKIPPED"
                ? `Skipped ${med.name} (${med.dosage}) scheduled for ${localTime}`
                : `Missed ${med.name} (${med.dosage}) scheduled for ${localTime}`;
              const activityType = status === "TAKEN" ? "DOSE_TAKEN" : status === "SKIPPED" ? "DOSE_SKIPPED" : "DOSE_MISSED";
              await query(db, "INSERT INTO activities (user_id,type,message,related_entity_type,related_entity_id,created_at) VALUES (?,?,?,?,?,NOW())",
                [Number(med.user_id), activityType, activityMsg, "INTAKE_LOG", logResult.insertId]);
            }
            return { success: true, logId: logResult.insertId };
          });
          return json(result);
        } catch (error) {
          const message = error instanceof Error ? error.message : "Unable to mark dose";
          if (message === "Access denied") return json({ message }, 403);
          if (message === "Medication or current schedule not found") return json({ message }, 404);
          if (message === "Dose deadline passed") return json({ code: "DOSE_DEADLINE_PASSED", message: "This dose has already been marked missed. The one-hour deadline has passed." }, 409);
          if (message === "Dose not yet due") return json({ code: "DOSE_NOT_DUE", message: "This dose is not scheduled to be taken yet." }, 409);
          if (message === "Dose deadline has not passed") return json({ message: "This dose is not yet past its one-hour deadline." }, 409);
          if (message === "Dose already final") return json({ message: "This dose is already taken, skipped, or missed and cannot be changed." }, 409);
          const dbError = error as { code?: unknown; errno?: unknown; sqlState?: unknown };
          // Do not report database/schema failures as a client-side 400. The
          // client should distinguish a bad request from a failed persistence
          // operation, while the log retains only safe error identifiers.
          console.error("[Dose Mark] Persistence failed", {
            code: typeof dbError?.code === "string" ? dbError.code : undefined,
            errno: typeof dbError?.errno === "number" ? dbError.errno : undefined,
            sqlState: typeof dbError?.sqlState === "string" ? dbError.sqlState : undefined
          });
          return json({ message: "Dose status could not be saved because of a server error. Please try again." }, 500);
        } finally {
          if (db) await db.end();
        }
      }

      if (path === "/api/logs/mark-missed-batch" && request.method === "POST") {
        const { body: b, error: parseError } = await requestBody(request);
        if (parseError) return json({ message: "Invalid JSON in request body" }, 400);

        const list = Array.isArray(b)
          ? b
          : Array.isArray((b as any)?.doses)
          ? (b as any).doses
          : Array.isArray((b as any)?.list)
          ? (b as any).list
          : (b as any)?.medicationId
          ? [b]
          : [];

        if (list.length === 0) {
          return json({ created: 0 });
        }

        // Deduplicate batch items by medId + date + time
        const seenKeys = new Set<string>();
        const uniqueList: any[] = [];
        for (const item of list) {
          const medId = Number(item?.medicationId ?? item?.medId);
          const rawTime = String(item?.time || "");
          const [h, m_min] = rawTime.split(":");
          const localTime = (h && m_min !== undefined) ? `${String(h).padStart(2, "0")}:${String(m_min).slice(0, 2).padStart(2, "0")}` : rawTime.substring(0, 5);
          const dateStr = String(item?.date || "");
          const key = `${medId}_${dateStr}_${localTime}`;
          if (!seenKeys.has(key)) {
            seenKeys.add(key);
            uniqueList.push({ ...item, medId, localTime, dateStr });
          }
        }

        let created = 0;
        let processed = 0;
        let skipped = 0;
        let failed = 0;
        let db: any = null;

        try {
          db = await getDbConnection(env);
          let evaluatedAccessCount = 0;
          let accessDeniedCount = 0;

          for (const req of uniqueList) {
            const medId = req.medId;
            if (!medId || isNaN(medId) || typeof req.dateStr !== "string" || typeof req.localTime !== "string") {
              skipped++;
              continue;
            }
            const localTime = req.localTime;
            if (!/^\d{4}-\d{2}-\d{2}$/.test(req.dateStr) || !/^\d{2}:\d{2}$/.test(localTime)) {
              skipped++;
              continue;
            }

            try {
              const transition = await transact(db, async () => {
                const med = await findActiveScheduledMedication(db, medId, req.date, localTime);
                if (!med) return null;
                // findActiveScheduledMedication is keyed by medication id;
                // enforce ownership directly without a second user lookup RTT.
                if (Number(med.user_id) !== actor.id) {
                  evaluatedAccessCount++;
                  accessDeniedCount++;
                  throw new Error("Access denied");
                }
                evaluatedAccessCount++;

                const zone = canonicalTimeZone(actor.time_zone) ?? "UTC";
                let scheduledInstant: Date;
                try {
                  scheduledInstant = resolveLocalOccurrence(req.date, localTime, zone);
                } catch {
                  return null;
                }
                if (!doseDeadlineReached(scheduledInstant)) return null;

                // Check existing intake_logs: never overwrite TAKEN or SKIPPED, and skip if already MISSED
                const [existingLogs] = await query<any[]>(db,
                  "SELECT id, status FROM intake_logs WHERE marker_user_id=? AND medication_id=? AND date=? AND TIME_FORMAT(time,'%H:%i')=? FOR UPDATE",
                  [med.user_id, med.id, req.date, localTime]);
                const existingLogStatuses = new Set(existingLogs.map(row => String(row.status || "").toUpperCase()));
                if (existingLogStatuses.has("TAKEN") || existingLogStatuses.has("SKIPPED")) {
                  return null;
                }

                const scheduleVersion = Number(med.schedule_version ?? 1);
                let occurrenceId: number | null = null;
                let changed = true;

                try {
                  occurrenceId = await upsertOccurrence(db, {
                    medicationId: Number(med.id),
                    userId: Number(med.user_id),
                    scheduleVersion,
                    localDate: req.date,
                    localTime,
                    scheduledAtUtc: mysqlDateTime(scheduledInstant)
                  });

                  // The conditional UPDATE in markOccurrenceMissed is the
                  // authoritative state/one-hour deadline check. A preceding
                  // SELECT FOR UPDATE was redundant and cost another TiDB RTT.
                  changed = await markOccurrenceMissed(db, occurrenceId);
                } catch (occErr) {
                  if (!optionalTableMissing(occErr, "dose_occurrences")) throw occErr;
                  occurrenceId = null;
                }

                // Idempotency: if dose_occurrences was present and unchanged, or intake_logs was already MISSED, do not duplicate
                if (!changed || existingLogStatuses.has("MISSED")) {
                  return null;
                }

                const log = await upsertIntakeLog(db, {
                  occurrenceId,
                  userId: Number(med.user_id),
                  medicationId: Number(med.id),
                  date: req.date,
                  time: localTime,
                  scheduledAt: mysqlDateTime(scheduledInstant),
                  status: "MISSED"
                }, existingLogs[0] ? Number(existingLogs[0].id) : null);

                await query(db,
                  "INSERT INTO activities (user_id,type,message,related_entity_type,related_entity_id,created_at) VALUES (?,'DOSE_MISSED',?,'INTAKE_LOG',?,NOW())",
                  [med.user_id, `Missed ${med.name} (${med.dosage}) scheduled for ${localTime}`, log.insertId]
                );

                const dose = {
                  occurrence_id: occurrenceId,
                  medication_id: Number(med.id),
                  user_id: Number(med.user_id),
                  schedule_version: scheduleVersion,
                  local_date: req.date,
                  time_str: localTime,
                  scheduled_at_utc: mysqlDateTime(scheduledInstant),
                  medication_name: String(med.name),
                  dosage: String(med.dosage),
                  event_type: "MISSED"
                };
                if (occurrenceId !== null) {
                  try {
                    await createMissedNotification(db, {
                      occurrenceId, medicationId: Number(med.id), userId: Number(med.user_id),
                      scheduleVersion, localDate: req.date, localTime, eventType: "MISSED"
                    }, String(med.name), String(med.dosage), historicalMissedDose(scheduledInstant.getTime()));
                  } catch (error) {
                    if (!optionalTableMissing(error, "missed_notifications")) throw error;
                  }
                }
                return dose;
              });

              processed++;
              if (transition && transition.occurrence_id) {
                created++;
                // createMissedNotification persisted a PENDING outbox record in
                // the same transaction as the dose transition. Let the scheduled
                // recovery worker dispatch it; keeping provider I/O out of this
                // request prevents a slow push service from timing out a write
                // that has already committed.
              } else if (transition) {
                created++;
              } else {
                skipped++;
              }
            } catch (doseErr) {
              const msg = doseErr instanceof Error ? doseErr.message : String(doseErr);
              if (msg === "Access denied") {
                failed++;
              } else {
                console.error(`[DoseBuddy API] mark-missed-batch item error for medId=${medId}:`, msg);
                failed++;
              }
            }
          }

          if (evaluatedAccessCount > 0 && accessDeniedCount === evaluatedAccessCount && created === 0 && processed === 0) {
            return json({ message: "Access denied" }, 403);
          }

          const wantsDetails = url.searchParams.get("details") === "true" || Boolean((b as any)?.details);
          if (wantsDetails) {
            return json({ created, processed, skipped, failed });
          }

          return json({ created });
        } catch (error) {
          const message = error instanceof Error ? error.message : "Unable to mark dose missed";
          console.error("[DoseBuddy API] mark-missed-batch error:", message);
          return json({ message }, message === "Access denied" ? 403 : 500);
        } finally {
          if (db) {
            try { await db.end(); } catch {}
          }
        }
      }

      // ── Dose Snooze ─────────────────────────────────────────────────────────
      // Create a dose identity only when the patient actually chooses Snooze.
      // The dashboard GET must remain read-only and cannot hold medication
      // locks while unrelated cards are loading.
      if (path === "/api/doses/prepare-snooze" && request.method === "POST") {
        const { body, error } = await requestBody(request);
        const medicationId = Number(body.medicationId);
        const date = String(body.date || "");
        const time = String(body.time || "");
        if (error || !Number.isSafeInteger(medicationId) || medicationId < 1 ||
            !/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{2}:\d{2}$/.test(time))
          return json({ message: "Invalid dose slot" }, 400);
        let db: any = null;
        try {
          db = await getDbConnection(env);
          const result = await transact(db, async () => {
            const med = await findActiveScheduledMedication(db, medicationId, date, time);
            if (!med || Number(med.user_id) !== actor.id) throw new Error("Dose not available");
            const zone = canonicalTimeZone(actor.time_zone) || "UTC";
            if (date !== zonedParts(Date.now(), zone).date) throw new Error("Dose not available");
            const scheduledAt = resolveLocalOccurrence(date, time, zone);
            const now = Date.now();
            if (now < scheduledAt.getTime() - 30 * 60_000 ||
                now >= scheduledAt.getTime() + 60 * 60_000) throw new Error("Dose not available");
            const [logs] = await query<Json[]>(db,
              "SELECT status FROM intake_logs WHERE marker_user_id=? AND medication_id=? AND date=? AND time=? LIMIT 1 FOR UPDATE",
              [actor.id, medicationId, date, `${time}:00`]);
            if (logs.some(row => ["TAKEN", "SKIPPED", "MISSED"].includes(String(row.status || "").toUpperCase())))
              throw new Error("Dose not available");
            return upsertOccurrence(db, { medicationId, userId: actor.id,
              scheduleVersion: Number(med.schedule_version ?? 1), localDate: date,
              localTime: time, scheduledAtUtc: mysqlDateTime(scheduledAt) });
          });
          return json({ occurrenceId: result });
        } catch (error) {
          if (error instanceof Error && error.message === "Dose not available")
            return json({ message: "This dose is no longer available to snooze" }, 409);
          throw error;
        } finally { if (db) await db.end(); }
      }
      const snoozeRoute = path.match(/^\/api\/doses\/(\d+)\/snooze$/);
      if (snoozeRoute && request.method === "POST") {
        const { body: b } = await requestBody(request);
        const minutes = Number(b.minutes);
        if (![10, 15, 20, 30, 60].includes(minutes)) return json({ message: "minutes must be 10, 15, 20, 30, or 60" }, 400);
        const occurrenceId = Number(snoozeRoute[1]);
        let db: any = null;
        try {
          db = await getDbConnection(env);
          const result = await transact(db, async () => {
            const [rows] = await db.query(
              "SELECT id, user_id, medication_id, state, snooze_until FROM dose_occurrences WHERE id=? FOR UPDATE",
              [occurrenceId]
            );
            const row = rows?.[0];
            if (!row) throw Object.assign(new Error("Occurrence not found"), { statusCode: 404 });
            // The row's user_id is the ownership key. The authenticated actor
            // is already a real user, so comparing IDs directly avoids an
            // extra user lookup without weakening the access check.
            if (Number(row.user_id) !== actor.id) throw new Error("Access denied");
            if (row.state !== "PENDING") throw Object.assign(
              new Error(`Cannot snooze a dose that is already ${row.state}`),
              { statusCode: 409 }
            );
            // A repeated request while this snooze is active must not push the
            // wake time forward. The patient may snooze again after it wakes.
            const currentWake = safeIsoDateTime(row.snooze_until);
            if (currentWake && Date.parse(currentWake) > Date.now()) return { occurrenceId, snoozeUntil: currentWake };
            // Use the action timestamp after the dose is due. The original
            // scheduled_at_utc stays unchanged for history and daily identity.
            const [updated] = await db.query(
              `UPDATE dose_occurrences SET snooze_until=DATE_ADD(GREATEST(UTC_TIMESTAMP(3),scheduled_at_utc),INTERVAL ? MINUTE),updated_at=UTC_TIMESTAMP(3)
               WHERE id=? AND user_id=? AND state='PENDING'
                 AND DATE_SUB(scheduled_at_utc, INTERVAL 30 MINUTE)<=UTC_TIMESTAMP(3)
                 AND DATE_ADD(GREATEST(scheduled_at_utc,COALESCE(snooze_until,scheduled_at_utc)), INTERVAL 60 MINUTE)>UTC_TIMESTAMP(3)
                 AND EXISTS (SELECT 1 FROM medications m WHERE m.id=dose_occurrences.medication_id
                   AND m.user_id=dose_occurrences.user_id AND m.active=1
                   AND m.schedule_version=dose_occurrences.schedule_version
                   AND m.start_date<=dose_occurrences.local_date
                   AND (m.end_date IS NULL OR m.end_date>=dose_occurrences.local_date)
                   AND EXISTS (SELECT 1 FROM medication_times mt WHERE mt.medication_id=m.id
                     AND TIME_FORMAT(mt.time_of_day,'%H:%i')=TIME_FORMAT(dose_occurrences.local_time,'%H:%i'))
                   AND NOT EXISTS (SELECT 1 FROM activities a WHERE a.user_id=m.user_id
                     AND a.related_entity_type='MEDICATION' AND a.related_entity_id=m.id
                     AND a.type IN ('MEDICINE_ADDED','MEDICINE_RESCHEDULED')
                     AND a.created_at>dose_occurrences.scheduled_at_utc))`,
              [minutes, occurrenceId, actor.id]
            );
            if (Number(updated.affectedRows) !== 1) throw Object.assign(
              new Error("The dose deadline has passed or its schedule changed"), { statusCode: 409 }
            );
            const [saved] = await db.query("SELECT snooze_until FROM dose_occurrences WHERE id=?", [occurrenceId]);
            return { occurrenceId, snoozeUntil: safeIsoDateTime(saved?.[0]?.snooze_until) };
          });
          return json(result);
        } catch (error) {
          const message = error instanceof Error ? error.message : "Unable to snooze dose";
          const statusCode = (error as any).statusCode;
          if (message === "Access denied") return json({ message }, 403);
          if (statusCode === 404) return json({ message }, 404);
          if (statusCode === 409) return json({ message }, 409);
          if (!optionalTableMissing(error, "dose_occurrences") && !columnMissing(error, "snooze_until")) {
            console.error("[Dose Snooze] Persistence failed", error instanceof Error ? error.message : error);
            return json({ message: "Snooze could not be saved because of a server error. Please try again." }, 500);
          }
          return json({ message: "Snooze is not available on this deployment" }, 503);
        } finally {
          if (db) await db.end();
        }
      }

      // ── Push Subscriptions ──────────────────────────────────────────────────
      if (path === "/api/user/time-zone" && request.method === "GET") {
        return json({ timeZone: canonicalTimeZone(actor.time_zone) });
      }

      if (path === "/api/user/time-zone" && request.method === "PUT") {
        const { body: b } = await requestBody(request);
        const timeZone = canonicalTimeZone(b.timeZone);
        if (!timeZone) return json({ message: "A valid IANA time zone is required" }, 400);
        try {
          const db = await getDbConnection(env);
          try {
            await transact(db, async () => {
              await query<Json[]>(db, "SELECT id FROM medications WHERE user_id=? FOR UPDATE", [actor.id]);
              const priorZone = canonicalTimeZone(actor.time_zone) || "UTC";
              const localToday = zonedParts(Date.now(), priorZone).date;
              await archiveUserMedicationDoses(db, actor.id, priorZone, localToday);
              await query(db, "UPDATE users SET time_zone=?,updated_at=NOW() WHERE id=?", [timeZone, actor.id]);
            });
          } finally { await db.end(); }
          return json({ timeZone });
        } catch (error) {
          if (optionalTableMissing(error, "streak_dose_history")) return json({ message: "Streak history migration is required before changing time zones" }, 503);
          if (!timeZoneSchemaNotReady(error)) throw error;
          // Do not guess UTC/India: this deployment's schema cannot persist a zone,
          // so server scheduling remains unavailable until the additive column exists.
          return json({
            timeZone: null,
            schedulingAvailable: false,
            needsTimeZoneSetup: true,
            message: "Time-zone storage is not available yet; medication reminders cannot be scheduled until setup is completed."
          }, 409);
        }
      }

      if (path === "/api/push/subscribe" && request.method === "POST") {
        const { body: b } = await requestBody(request);
        if (!b.subscription) return json({ message: "Missing subscription data" }, 400);
        // Server-side body validation. A generic message is returned on failure so
        // the endpoint value, keys, or any other data are never echoed back.
        const base64Url = (value: unknown) => typeof value === "string" && value.length > 0 && /^[A-Za-z0-9_-]+$/.test(value);
        const sub: any = b.subscription;
        let endpointIsHttps = false;
        if (typeof sub?.endpoint === "string") {
          try { endpointIsHttps = new URL(sub.endpoint).protocol === "https:"; } catch { endpointIsHttps = false; }
        }
        if (!endpointIsHttps || !sub?.keys || !base64Url(sub.keys.p256dh) || !base64Url(sub.keys.auth)) {
          return json({ message: "Invalid push subscription" }, 400);
        }
        const subscriptionZone = b.timeZone === undefined ? null : canonicalTimeZone(b.timeZone);
        if (b.timeZone !== undefined && !subscriptionZone) return json({ message: "Invalid IANA time zone" }, 400);

        const endpoint = sub.endpoint;
        // Persist only a coarse device label alongside the subscription. The raw
        // User-Agent and endpoint are never returned by health diagnostics.
        const subscriptionData = JSON.stringify({ ...sub, dosebuddyDeviceLabel: safePushDeviceLabel(request.headers.get("user-agent")) });
        let db: any = null;
        try {
          if (subscriptionZone) await query(env, "UPDATE users SET time_zone=?,updated_at=NOW() WHERE id=? AND (time_zone IS NULL OR time_zone='')", [subscriptionZone, actor.id]);
          db = await getDbConnection(env);
          await db.beginTransaction();
          // Idempotent per-endpoint upsert with ownership takeover for actor.id.
          // Full-value WHERE endpoint=? TEXT equality (idx_endpoint is only a
          // non-unique prefix index). Only the matched endpoint's row is touched;
          // this user's other devices (different endpoints) stay active=1.
          const [updateResult] = await db.query(
            "UPDATE push_subscriptions SET user_id=?, subscription_data=?, active=1, updated_at=NOW() WHERE endpoint=?",
            [actor.id, subscriptionData, endpoint]
          );
          if (!updateResult || Number(updateResult.affectedRows) === 0) {
            await db.query(
              "INSERT INTO push_subscriptions (user_id, endpoint, subscription_data, active, created_at) VALUES (?, ?, ?, 1, NOW())",
              [actor.id, endpoint, subscriptionData]
            );
          }
          await db.commit();
          return json({ success: true, message: "Push subscription registered" });
        } catch (error) {
          if (db) { try { await db.rollback(); } catch {} }
          console.error("[Push Subscribe] Error:", error);
          return json({ message: "Failed to register push subscription" }, 500);
        } finally {
          if (db) { try { await db.end(); } catch {} }
        }
      }

      if (path === "/api/push/unsubscribe" && request.method === "POST") {
        const { body: b } = await requestBody(request);
        
        try {
          if (b.endpoint) {
            await query(
              env,
              "UPDATE push_subscriptions SET active = 0 WHERE user_id = ? AND endpoint = ?",
              [actor.id, b.endpoint]
            );
          } else {
            // Unsubscribe all for this user
            await query(
              env,
              "UPDATE push_subscriptions SET active = 0 WHERE user_id = ?",
              [actor.id]
            );
          }

          return json({ success: true, message: "Push subscription removed" });
        } catch (error) {
          console.error("[Push Unsubscribe] Error:", error);
          return json({ message: "Failed to remove push subscription" }, 500);
        }
      }

      if (path === "/api/push/vapid-key" && request.method === "GET") {
        if (!env.VAPID_PUBLIC_KEY) {
          return json({ message: "VAPID not configured" }, 500);
        }
        return json({ publicKey: env.VAPID_PUBLIC_KEY });
      }

      if (path === "/api/push/test" && request.method === "POST") {
        if (!env.VAPID_PUBLIC_KEY || !env.VAPID_PRIVATE_KEY || !env.VAPID_EMAIL) {
          return json({
            code: "VAPID_NOT_CONFIGURED",
            message: "Background push is unavailable because the Worker is missing its VAPID configuration."
          }, 503);
        }
        const testBody = await request.text();
        if (testBody.length > 4096) return json({ code: "INVALID_PUSH_ENDPOINT", message: "This device's push registration is invalid. Enable notifications again." }, 400);
        let testRequest: { endpoint?: unknown } = {};
        if (testBody.trim()) {
          try {
            const parsed = JSON.parse(testBody);
            if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Invalid test request");
            testRequest = parsed;
          } catch {
            return json({ code: "INVALID_PUSH_ENDPOINT", message: "This device's push registration is invalid. Enable notifications again." }, 400);
          }
        }
        const requestedEndpoint = testRequest.endpoint;
        if (requestedEndpoint !== undefined &&
            (typeof requestedEndpoint !== "string" || !requestedEndpoint.startsWith("https://") || requestedEndpoint.length > 2048)) {
          return json({ code: "INVALID_PUSH_ENDPOINT", message: "This device's push registration is invalid. Enable notifications again." }, 400);
        }
        let db: any = null;
        try {
          db = await getDbConnection(env);
          const [savedSubscriptions] = await query<any[]>(db,
            `SELECT id,endpoint,subscription_data FROM push_subscriptions WHERE user_id=? AND active=1${requestedEndpoint ? " AND endpoint=?" : ""}`,
            requestedEndpoint ? [actor.id, requestedEndpoint] : [actor.id]);
          // Legacy rows can contain the same browser endpoint more than once.
          // A test press should never display twice on that browser.
          const subscriptions = [...new Map(savedSubscriptions.map(sub => [sub.endpoint, sub])).values()];
          if (!subscriptions.length) {
            return json({ code: "PUSH_SUBSCRIPTION_MISSING", message: requestedEndpoint
              ? "This device has no active background push subscription. Enable reminders on this device first."
              : "This account has no active background push subscription. Enable reminders first." }, 409);
          }

          // Rolling 3-per-60s rate limit, counting DISTINCT event_id (presses),
          // not ledger rows, so it holds for multi-device users where one press
          // fans out to several rows sharing one event_id. Reject the 4th press
          // in-window WITHOUT sending and WITHOUT writing a ledger row.
          const [[rateRow]] = await query<Array<{ c: number }>>(db,
            "SELECT COUNT(DISTINCT event_id) AS c FROM push_delivery_attempts WHERE user_id=? AND event_type='TEST' AND attempted_at >= DATE_SUB(NOW(3), INTERVAL 60 SECOND)",
            [actor.id]);
          if (rateRow && Number(rateRow.c) >= 3) {
            return json({ code: "RATE_LIMITED", message: "Too many test notifications. Please wait a minute before trying again." }, 429);
          }

          const eventId = `TEST:${actor.id}:${crypto.randomUUID()}`;
          const payload = {
            title: "DoseBuddy Background Push Test",
            body: "This was sent by the DoseBuddy Worker through your saved push subscription.",
            tag: `dosebuddy-${eventId}`,
            data: { type: "push-test", eventId, url: "/" }
          };
          const attempts: Array<{ outcome: string; providerStatus: number | null; errorCategory: string | null; latencyMs: number; ledgerRecorded: boolean }> = [];
          for (const subscription of subscriptions) {
            const startedAt = Date.now();
            let outcome = "FAILED", providerStatus: number | null = null, errorCategory: string | null = null;
            try {
              const result = await sendWebPush(
                JSON.parse(subscription.subscription_data) as PushSubscriptionData,
                payload,
                vapidConfig(env)
              );
              providerStatus = result.status;
              outcome = result.expired ? "EXPIRED" : result.ok ? "SENT" : result.retryable ? "RETRY" : "FAILED";
              if (result.expired) await query(db, "UPDATE push_subscriptions SET active=0 WHERE id=?", [subscription.id]);
              if (!result.ok) errorCategory = result.expired ? "expired-subscription" : result.retryable ? "provider-retryable" : "provider-rejected";
            } catch {
              errorCategory = "push-preparation-failed";
            }
            const latencyMs = Date.now() - startedAt;
            let ledgerRecorded = false;
            try {
              await query(db,
                `INSERT INTO push_delivery_attempts
                  (event_id,occurrence_id,medication_id,schedule_version,user_id,subscription_id,event_type,scheduled_at,attempted_at,provider_status,outcome,processing_lag_ms,delivery_latency_ms,retry_count,error_category)
                 VALUES (?,NULL,NULL,0,?,?, 'TEST',NULL,NOW(3),?,?,0,?,0,?)`,
                [eventId, actor.id, subscription.id, providerStatus, outcome, latencyMs, errorCategory]);
              ledgerRecorded = true;
            } catch (error) {
              // Provider acceptance is still reported accurately if diagnostics
              // persistence fails; never claim the attempt ledger was recorded.
              console.error("[Push Test] Delivery-attempt ledger write failed", {
                code: (error as any)?.code,
                errno: (error as any)?.errno
              });
            }
            attempts.push({ outcome, providerStatus, errorCategory, latencyMs, ledgerRecorded });
          }
          const accepted = attempts.filter(attempt => attempt.outcome === "SENT").length;
          console.info("[Push Test] Delivery summary", {
            activeSubscriptions: subscriptions.length,
            attempts: attempts.length,
            accepted,
            retry: attempts.filter(attempt => attempt.outcome === "RETRY").length,
            expired: attempts.filter(attempt => attempt.outcome === "EXPIRED").length,
            failed: attempts.filter(attempt => attempt.outcome === "FAILED").length,
            providerStatuses: attempts.map(attempt => attempt.providerStatus).filter((status): status is number => status !== null)
          });
          return json({
            success: accepted > 0,
            providerAcceptedCount: accepted,
            attemptCount: attempts.length,
            attempts,
            message: accepted > 0
              ? "The push service accepted the test. This does not confirm that the device displayed it."
              : "The push service did not accept the test. See the attempt outcome for details."
          }, accepted > 0 ? 200 : 502);
        } catch (error) {
          if (optionalTableMissing(error, "push_subscriptions")) {
            return json({ code: "PUSH_STORAGE_NOT_CONFIGURED", message: "Push subscription storage is not installed. Apply the notification database migration." }, 503);
          }
          const dbError = error as { code?: unknown; errno?: unknown };
          console.error("[Push Test] Request failed", { code: dbError?.code, errno: dbError?.errno });
          return json({ code: "PUSH_TEST_FAILED", message: "The server could not run the push test." }, 500);
        } finally {
          if (db) await db.end();
        }
      }

      // Account-level in-app events. A stable event key makes repeated page
      // initialization and a second device idempotent at the database boundary.
      if (path === "/api/notifications/in-app" && request.method === "GET") {
        try {
          const [rows] = await query<Json[]>(env,
            "SELECT id,event_key AS eventKey,type,title,body,created_at AS createdAt,read_at AS readAt,dismissed_at AS dismissedAt FROM in_app_notifications WHERE user_id=? ORDER BY created_at DESC,id DESC LIMIT 100",
            [actor.id]);
          return json(rows);
        } catch (error) {
          if (optionalTableMissing(error, "in_app_notifications")) return json({ message: "In-app notification migration is required" }, 503);
          throw error;
        }
      }
      if (path === "/api/notifications/in-app" && request.method === "POST") {
        const { body, error } = await requestBody(request);
        const eventKey = String(body.eventKey || "");
        const type = String(body.type || "");
        const title = String(body.title || "").trim();
        const message = String(body.body || "").trim();
        if (error || !/^[a-zA-Z0-9:_-]{8,191}$/.test(eventKey) ||
            !["reminder", "adherence", "ai", "info"].includes(type) ||
            !title || title.length > 120 || !message || message.length > 500)
          return json({ message: "Invalid notification" }, 400);
        try {
          await query(env,
            "INSERT INTO in_app_notifications (user_id,event_key,type,title,body) VALUES (?,?,?,?,?) ON DUPLICATE KEY UPDATE id=id",
            [actor.id, eventKey, type, title, message]);
          const [rows] = await query<Json[]>(env,
            "SELECT id,read_at AS readAt,dismissed_at AS dismissedAt FROM in_app_notifications WHERE user_id=? AND event_key=? LIMIT 1",
            [actor.id, eventKey]);
          return json({ id: Number(rows[0]?.id), readAt: rows[0]?.readAt || null,
            dismissed: Boolean(rows[0]?.dismissedAt) });
        } catch (error) {
          if (optionalTableMissing(error, "in_app_notifications")) return json({ message: "In-app notification migration is required" }, 503);
          throw error;
        }
      }
      const readInApp = path.match(/^\/api\/notifications\/in-app\/(\d+)\/read$/);
      if (readInApp && request.method === "POST") {
        const [result] = await query<Json>(env,
          "UPDATE in_app_notifications SET read_at=COALESCE(read_at,UTC_TIMESTAMP(3)) WHERE id=? AND user_id=? AND dismissed_at IS NULL",
          [Number(readInApp[1]), actor.id]);
        if (Number(result.affectedRows)) return json({ success: true });
        const [existing] = await query<Json[]>(env,
          "SELECT id FROM in_app_notifications WHERE id=? AND user_id=? AND dismissed_at IS NULL LIMIT 1",
          [Number(readInApp[1]), actor.id]);
        return existing.length ? json({ success: true }) : json({ message: "Notification not found" }, 404);
      }
      if (path === "/api/notifications/in-app/read-all" && request.method === "POST") {
        await query(env,
          "UPDATE in_app_notifications SET read_at=UTC_TIMESTAMP(3) WHERE user_id=? AND read_at IS NULL AND dismissed_at IS NULL", [actor.id]);
        return json({ success: true });
      }
      if (path === "/api/notifications/in-app/dismiss-all" && request.method === "POST") {
        await query(env,
          "UPDATE in_app_notifications SET dismissed_at=UTC_TIMESTAMP(3) WHERE user_id=? AND dismissed_at IS NULL", [actor.id]);
        return json({ success: true });
      }

      // Missed-dose history is a read-only projection of committed events.
      // These routes never call the push sender or create delivery claims.
      if (path === "/api/notifications/missed" && request.method === "GET") {
        try {
          const [rows] = await query<Json[]>(env,
            `SELECT id,event_id AS eventId,title,body,
                    DATE_FORMAT(local_date,'%Y-%m-%d') AS localDate,
                    TIME_FORMAT(local_time,'%H:%i') AS \`localTime\`,
                    created_at AS createdAt,read_at AS readAt,dismissed_at AS dismissedAt,
                    push_outcome AS pushOutcome
             FROM missed_notifications WHERE user_id=? ORDER BY created_at DESC,id DESC LIMIT 100`, [actor.id]);
          return json(rows);
        } catch (error) {
          if (optionalTableMissing(error, "missed_notifications"))
            return json({ message: "Missed notification history is not installed." }, 503);
          if (columnMissing(error, "dismissed_at"))
            return json({ message: "Missed notification migration is required." }, 503);
          throw error;
        }
      }
      const readMissed = path.match(/^\/api\/notifications\/missed\/(\d+)\/read$/);
      if (readMissed && request.method === "POST") {
        try {
          const [result] = await query<Json>(env,
            "UPDATE missed_notifications SET read_at=COALESCE(read_at,UTC_TIMESTAMP(3)) WHERE id=? AND user_id=?",
            [Number(readMissed[1]), actor.id]);
          if (Number(result.affectedRows)) return json({ success: true });
          const [existing] = await query<Json[]>(env,
            "SELECT id FROM missed_notifications WHERE id=? AND user_id=? LIMIT 1",
            [Number(readMissed[1]), actor.id]);
          return existing.length ? json({ success: true }) : json({ message: "Notification not found" }, 404);
        } catch (error) {
          if (optionalTableMissing(error, "missed_notifications")) return json({ message: "Missed notification history is not installed." }, 503);
          throw error;
        }
      }
      if (path === "/api/notifications/missed/read-all" && request.method === "POST") {
        try {
          await query(env, "UPDATE missed_notifications SET read_at=UTC_TIMESTAMP(3) WHERE user_id=? AND read_at IS NULL", [actor.id]);
          return json({ success: true });
        } catch (error) {
          if (optionalTableMissing(error, "missed_notifications")) return json({ message: "Missed notification history is not installed." }, 503);
          throw error;
        }
      }
      if (path === "/api/notifications/missed/dismiss-all" && request.method === "POST") {
        try {
          await query(env,
            "UPDATE missed_notifications SET dismissed_at=UTC_TIMESTAMP(3) WHERE user_id=? AND dismissed_at IS NULL", [actor.id]);
          return json({ success: true });
        } catch (error) {
          if (optionalTableMissing(error, "missed_notifications") || columnMissing(error, "dismissed_at"))
            return json({ message: "Missed notification migration is required" }, 503);
          throw error;
        }
      }

      // ── Notification health (evidence only; the §5.2 status enum is resolved
      //    client-side, never here) ──────────────────────────────────────────
      const notifHealth = path.match(/^\/api\/notifications\/health\/(\d+)$/);
      if (notifHealth && request.method === "GET") {
        // Load the target by id, then reuse the case-normalized `accessible`
        // helper verbatim. A missing target returns 403 (not 404) so a caller
        // cannot enumerate which user ids exist — "not found" and "not allowed"
        // are deliberately indistinguishable here.
        const target = await getUser(env, Number(notifHealth[1]));
        if (!target) return json({ message: "Access denied" }, 403);
        if (!await accessible(env, actor, target, "missedDoseAlerts")) return json({ message: "Access denied" }, 403);

        const vapidConfigured = !!(env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_KEY && env.VAPID_EMAIL);
        const [[subRow]] = await query<Array<{ c: number }>>(
          env,
          "SELECT COUNT(*) AS c FROM push_subscriptions WHERE user_id=? AND active=1",
          [target.id]
        );
        const activeCount = Number(subRow?.c || 0);

        let devices: Array<Record<string, unknown>> = [];
        let lastDispatch: Record<string, unknown> | null = null;
        let lastTest: Record<string, unknown> | null = null;
        let recentFailures: Array<Record<string, unknown>> = [];
        try {
          const [deviceRows] = await query<any[]>(
            env,
            "SELECT id,active,created_at,updated_at,subscription_data FROM push_subscriptions WHERE user_id=? ORDER BY id",
            [target.id]
          );
          const labels = new Map<number, { label: string; index: number }>();
          devices = deviceRows.map((device, index) => {
            let label = "Browser device";
            try {
              const savedLabel = JSON.parse(String(device.subscription_data || "{}")).dosebuddyDeviceLabel;
              if (typeof savedLabel === "string" && /^(Android|iPhone\/iPad|Windows|Mac|Linux|Browser) · (Chrome|Safari|Firefox|Edge|Browser)$/.test(savedLabel)) label = savedLabel;
            } catch { /* A legacy subscription has no safe device label. */ }
            labels.set(Number(device.id), { label: `${label} · device ${index + 1}`, index });
            return {
              label: `${label} · device ${index + 1}`,
              active: Boolean(device.active),
              registeredAt: device.updated_at ?? device.created_at ?? null,
              lastAttemptAt: null,
              lastOutcome: null,
              eventType: null,
              providerStatus: null,
              failureExplanation: null,
              displayConfirmed: false,
              attemptReference: null
            };
          });
          const [deviceAttempts] = await query<any[]>(
            env,
            "SELECT id,subscription_id,event_type,outcome,attempted_at,provider_status,error_category FROM push_delivery_attempts WHERE user_id=? ORDER BY attempted_at DESC,id DESC LIMIT 200",
            [target.id]
          );
          const latestBySubscription = new Map<number, any>();
          for (const attempt of deviceAttempts) {
            const id = Number(attempt.subscription_id);
            if (!latestBySubscription.has(id)) latestBySubscription.set(id, attempt);
          }
          for (const [subscriptionId, { index }] of labels) {
            const attempt = latestBySubscription.get(subscriptionId);
            if (!attempt) continue;
            devices[index] = {
              ...devices[index],
              lastAttemptAt: attempt.attempted_at ?? null,
              lastOutcome: attempt.outcome ?? null,
              eventType: attempt.event_type ?? null,
              providerStatus: attempt.provider_status ?? null,
              failureExplanation: ["RETRY", "FAILED", "EXPIRED", "UNCERTAIN"].includes(String(attempt.outcome || ""))
                ? explainFailure(attempt.outcome, attempt.error_category)
                : null,
              attemptReference: attempt.id == null ? null : String(attempt.id)
            };
          }

          const [dispatchRows] = await query<any[]>(
            env,
            "SELECT outcome,event_type,attempted_at,provider_status FROM push_delivery_attempts WHERE user_id=? AND event_type IN ('REMINDER','MISSED') ORDER BY attempted_at DESC LIMIT 1",
            [target.id]
          );
          if (dispatchRows[0]) {
            lastDispatch = {
              outcome: dispatchRows[0].outcome ?? null,
              eventType: dispatchRows[0].event_type ?? null,
              attemptedAt: dispatchRows[0].attempted_at ?? null,
              providerStatus: dispatchRows[0].provider_status ?? null
            };
          }

          const [testRows] = await query<any[]>(
            env,
            "SELECT outcome,attempted_at,provider_status FROM push_delivery_attempts WHERE user_id=? AND event_type='TEST' ORDER BY attempted_at DESC LIMIT 1",
            [target.id]
          );
          if (testRows[0]) {
            lastTest = {
              outcome: testRows[0].outcome ?? null,
              attemptedAt: testRows[0].attempted_at ?? null,
              providerStatus: testRows[0].provider_status ?? null
            };
          }

          const [failureRows] = await query<any[]>(
            env,
            "SELECT outcome,error_category,attempted_at FROM push_delivery_attempts WHERE user_id=? AND event_type IN ('REMINDER','MISSED') AND outcome IN ('RETRY','EXPIRED','FAILED','UNCERTAIN') ORDER BY attempted_at DESC LIMIT 5",
            [target.id]
          );
          recentFailures = failureRows.map(row => ({
            outcome: row.outcome ?? null,
            category: row.error_category ?? null,
            attemptedAt: row.attempted_at ?? null,
            explanation: explainFailure(row.outcome, row.error_category)
          }));
        } catch (error) {
          // Legacy/partial schema: the ledger table is absent. Degrade to
          // subscription-only facts rather than reporting a false success.
          if (!optionalTableMissing(error, "push_delivery_attempts")) throw error;
          lastDispatch = null;
          lastTest = null;
          recentFailures = [];
        }

        const actionRequired = activeCount === 0 || recentFailures.length > 0;
        return json({
          subscription: { exists: activeCount > 0, active: activeCount > 0, count: activeCount },
          devices,
          vapidConfigured,
          lastDispatch,
          lastTest,
          recentFailures,
          actionRequired
        });
      }

      const logsHistory = path.match(/^\/api\/logs\/history\/(\d+)$/);
      if (logsHistory && request.method === "GET") {
        const target = await getUser(env, Number(logsHistory[1]));
        if (!target) return json({ message: "User not found" }, 400);
        if (!await accessible(env, actor, target, "viewAdherenceHistory")) return json({ message: "Access denied" }, 403);

        const page = Number(url.searchParams.get("page") ?? 0);
        const size = Number(url.searchParams.get("size") ?? 100);
        if (!Number.isInteger(page) || page < 0 || page > 20 ||
            !Number.isInteger(size) || size < 1 || size > 100)
          return json({ message: "History page must be 0 to 20 and size must be 1 to 100" }, 400);
        const offset = page * size;
        const from = url.searchParams.get("from") || "";
        const to = url.searchParams.get("to") || "";
        const medicine = (url.searchParams.get("medicine") || "").trim().slice(0, 100);
        const status = (url.searchParams.get("status") || "").toUpperCase();
        if ((from && !/^\d{4}-\d{2}-\d{2}$/.test(from)) || (to && !/^\d{4}-\d{2}-\d{2}$/.test(to)) ||
            (from && to && from > to) || (status && !["TAKEN", "MISSED", "SKIPPED"].includes(status))) {
          return json({ message: "Invalid history filter" }, 400);
        }
        const filters = ["l.marker_user_id=?"];
        const params: Array<string | number> = [target.id];
        if (from) { filters.push("l.date>=?"); params.push(from); }
        if (to) { filters.push("l.date<=?"); params.push(to); }
        if (medicine) { filters.push("m.name LIKE ?"); params.push(`%${medicine}%`); }
        if (status) { filters.push("l.status=?"); params.push(status); }

        const [rows] = await query<Json[]>(
          env,
          `SELECT l.id, DATE_FORMAT(l.date,'%Y-%m-%d') AS date, TIME_FORMAT(l.time,'%H:%i') AS time, l.medication_id AS medicationId, m.name AS medicineName, m.dosage, l.status FROM intake_logs l JOIN medications m ON m.id=l.medication_id WHERE ${filters.join(" AND ")} AND l.status IN ('TAKEN','MISSED','SKIPPED') ORDER BY l.date DESC, l.time DESC, l.id DESC LIMIT ${offset + size}`,
          params
        );
        const archived = (await archivedAdherenceRows(env, target.id, from || undefined, to || undefined, offset + size, medicine, status))
          .filter(row => row.status !== "PENDING" && (!medicine || String(row.medicineName || "").toLowerCase().includes(medicine.toLowerCase())) &&
            (!from || String(row.date) >= from) && (!to || String(row.date) <= to) && (!status || row.status === status));
        const combined = [...rows, ...archived].sort((a, b) =>
          String(b.date).localeCompare(String(a.date)) || String(b.time).localeCompare(String(a.time)) || Number(b.id) - Number(a.id));
        return json(combined.slice(offset, offset + size));
      }

      const logsSummary = path.match(/^\/api\/logs\/summary(?:\/week)?\/(\d+)$/);
      if (logsSummary && request.method === "GET") {
        const target = await getUser(env, Number(logsSummary[1]));
        if (!target) return json({ message: "User not found" }, 400);
        if (!await accessible(env, actor, target, "viewAdherenceHistory")) return json({ message: "Access denied" }, 403);

        const isWeek = path.includes("/summary/week/");
        const days = isWeek ? 7 : Math.min(3650, Math.max(1, parseInt(url.searchParams.get("days") || "7", 10)));
        const zone = canonicalTimeZone(target.time_zone) || "UTC";
        const today = zonedParts(Date.now(), zone).date;
        const firstDay = addLocalDays(today, -(days - 1));

        const [logCounts] = await query<Json[]>(
          env,
          "SELECT DATE_FORMAT(date,'%Y-%m-%d') AS day_str, SUM(status='TAKEN') AS taken, SUM(status='MISSED') AS missed FROM intake_logs WHERE marker_user_id=? AND date>=? AND date<=? GROUP BY day_str",
          [target.id, firstDay, today]
        );

        const countMap = new Map<string, { taken: number; missed: number }>();
        for (const c of logCounts) {
          countMap.set(c.day_str, { taken: Number(c.taken || 0), missed: Number(c.missed || 0) });
        }
        for (const row of await archivedAdherenceRows(env, target.id, firstDay, today)) {
          const day = countMap.get(row.date) || { taken: 0, missed: 0 };
          if (row.status === "TAKEN") day.taken++;
          if (row.status === "MISSED") day.missed++;
          countMap.set(row.date, day);
        }

        const result: Array<{ date: string; taken: number; missed: number; takenCount: number; missedCount: number }> = [];
        for (let i = days - 1; i >= 0; i--) {
          const dStr = addLocalDays(today, -i);
          const c = countMap.get(dStr) || { taken: 0, missed: 0 };
          result.push({ date: dStr, taken: c.taken, missed: c.missed, takenCount: c.taken, missedCount: c.missed });
        }

        return json(result);
      }

      const logsStats = path.match(/^\/api\/logs\/adherence\/stats\/(\d+)$/);
      if (logsStats && request.method === "GET") {
        const target = await getUser(env, Number(logsStats[1]));
        if (!target) return json({ message: "User not found" }, 400);
        if (!await accessible(env, actor, target, "viewAdherenceHistory")) return json({ message: "Access denied" }, 403);

        const days = Math.min(3650, Math.max(0, parseInt(url.searchParams.get("days") || "0", 10)));
        const zone = canonicalTimeZone(target.time_zone) || "UTC";
        const today = zonedParts(Date.now(), zone).date;
        const filter = days > 0 ? "AND date>=? AND date<=?" : "AND date<=?";

        const [counts] = await query<Json[]>(
          env,
          `SELECT
             COUNT(*) AS total,
             SUM(status='TAKEN') AS taken,
             SUM(status='MISSED') AS missed,
             SUM(status='SKIPPED') AS skipped
           FROM intake_logs WHERE marker_user_id=? ${filter}`,
          days > 0 ? [target.id, addLocalDays(today, -(days - 1)), today] : [target.id, today]
        );

        // These named calendar windows do not change with the Analytics tab.
        const [missedWindows] = await query<Json[]>(env,
          `SELECT SUM(date=? AND status='MISSED') AS missedToday,
                  SUM(date>=? AND status='MISSED') AS missedThisWeek,
                  SUM(status='MISSED') AS missedThisMonth
           FROM intake_logs WHERE marker_user_id=? AND date>=? AND date<=?`,
          [today, addLocalDays(today, -6), target.id, addLocalDays(today, -29), today]);

        const archiveFrom = days > 0 ? addLocalDays(today, -(Math.max(days, 30) - 1)) : undefined;
        const archived = await archivedAdherenceRows(env, target.id, archiveFrom, days > 0 ? today : undefined);
        const firstDay = days > 0 ? addLocalDays(today, -(days - 1)) : null;
        const inPeriod = archived.filter(row => row.date <= today && (!firstDay || row.date >= firstDay));
        // Archived PENDING rows are evidence that a removed medicine had an
        // unfinished slot, not recorded actions or an open current schedule.
        const total = Number(counts[0]?.total || 0) + inPeriod.filter(row => row.status !== "PENDING").length;
        const taken = Number(counts[0]?.taken || 0) + inPeriod.filter(row => row.status === "TAKEN").length;
        const missed = Number(counts[0]?.missed || 0) + inPeriod.filter(row => row.status === "MISSED").length;
        const skipped = Number(counts[0]?.skipped || 0) + inPeriod.filter(row => row.status === "SKIPPED").length;
        // Adherence formula: taken / (taken + missed + skipped). Pending doses do not
        // reduce the rate because they may still be taken; they are reported separately
        // for UI display only. Do not silently change this formula without updating this
        // comment and the corresponding test.
        const completed = taken + missed + skipped;
        const adherencePercentage = completed > 0 ? Math.round((taken * 1000.0) / completed) / 10.0 : 0.0;

        // Match the dashboard: open slots on today's active schedule, even if
        // the scheduled job has not materialized a dose_occurrences row yet.
        let pending = 0;
        const [pendingRows] = await query<Json[]>(env,
          `SELECT COUNT(*) AS pending FROM medications m JOIN medication_times mt ON mt.medication_id=m.id
           WHERE m.user_id=? AND m.active=1 AND m.start_date<=? AND (m.end_date IS NULL OR m.end_date>=?)
             AND NOT EXISTS (SELECT 1 FROM intake_logs l WHERE l.marker_user_id=? AND l.medication_id=m.id
               AND l.date=? AND l.time=mt.time_of_day AND l.status IN ('TAKEN','MISSED','SKIPPED'))`,
          [target.id, today, today, target.id, today]);
        pending = Number(pendingRows[0]?.pending || 0);

        const [mostMissedRows] = await query<Json[]>(
          env,
          `SELECT m.name, COUNT(*) AS count FROM intake_logs l JOIN medications m ON m.id=l.medication_id
           WHERE l.marker_user_id=? AND l.status='MISSED' ${days > 0 ? "AND l.date>=?" : ""} AND l.date<=?
           GROUP BY m.name ORDER BY count DESC`,
          days > 0 ? [target.id, firstDay, today] : [target.id, today]
        );
        const missedByMedicine = new Map<string, number>();
        for (const row of mostMissedRows) missedByMedicine.set(String(row.name), Number(row.count || 0));
        for (const row of inPeriod) if (row.status === "MISSED") {
          const name = String(row.medicineName || "Medication");
          missedByMedicine.set(name, (missedByMedicine.get(name) || 0) + 1);
        }
        const mostMissed = [...missedByMedicine].sort((a, b) => b[1] - a[1])[0];
        const archivedMissed = archived.filter(row => row.status === "MISSED" && row.date <= today);

        return json({
          total,
          taken,
          missed,
          skipped,
          pending,
          // The existing History and Analytics views consume the DTO field names
          // also used by the former Java backend. Keep the short names for other
          // clients, and expose both shapes from the same calculated values.
          totalDoses: taken + missed + skipped + pending,
          takenDoses: taken,
          missedDoses: missed,
          pendingDoses: pending,
          adherencePercentage,
          missedToday: Number(missedWindows[0]?.missedToday || 0) + archivedMissed.filter(row => row.date === today).length,
          missedThisWeek: Number(missedWindows[0]?.missedThisWeek || 0) + archivedMissed.filter(row => row.date >= addLocalDays(today, -6)).length,
          missedThisMonth: Number(missedWindows[0]?.missedThisMonth || 0) + archivedMissed.filter(row => row.date >= addLocalDays(today, -29)).length,
          mostMissedMedicine: mostMissed?.[0] || "-",
          mostMissedCount: mostMissed?.[1] || 0
        });
      }

      // ── BMI Records ─────────────────────────────────────────────────────
      if (path === "/api/bmi/calculate" && request.method === "POST") {
        const { body: b } = await requestBody(request);
        const height = Number(b.height);
        const weight = Number(b.weight);
        if (!height || height < 50 || height > 300) return json({ message: "Height must be between 50 and 300 cm" }, 400);
        if (!weight || weight < 20 || weight > 500) return json({ message: "Weight must be between 20 and 500 kg" }, 400);

        const heightM = height / 100.0;
        const rawBmi = weight / (heightM * heightM);
        const bmiValue = Math.round(rawBmi * 10) / 10;
        const category = bmiValue < 18.5 ? "UNDERWEIGHT" : bmiValue < 25.0 ? "NORMAL" : bmiValue < 30.0 ? "OVERWEIGHT" : "OBESE";

        let db: any = null;
        try {
          db = await getDbConnection(env);
          const [ins] = await query<{ insertId: number }>(
            db,
            "INSERT INTO bmi_records (user_id,height,weight,bmi_value,bmi_category,created_at) VALUES (?,?,?,?,?,NOW())",
            [actor.id, height, weight, bmiValue, category]
          );
          await query(
            db,
            "INSERT INTO activities (user_id,type,message,related_entity_type,related_entity_id,created_at) VALUES (?,?,?,?,?,NOW())",
            [actor.id, "BMI_CALCULATED", `BMI calculated: ${bmiValue} (${category})`, "BMI_RECORD", ins.insertId]
          );

          const [rows] = await query<Json[]>(db, "SELECT * FROM bmi_records WHERE id=?", [ins.insertId]);
          return json(buildBmiResponse(rows[0]));
        } finally {
          if (db) await db.end();
        }
      }

      const bmiLatest = path.match(/^\/api\/bmi\/latest\/(\d+)$/);
      if (bmiLatest && request.method === "GET") {
        const target = await getUser(env, Number(bmiLatest[1]));
        if (!target) return json({ message: "User not found" }, 404);
        if (!await accessible(env, actor, target)) return json({ message: "Access denied" }, 403);

        const [rows] = await query<Json[]>(env, "SELECT * FROM bmi_records WHERE user_id=? ORDER BY created_at DESC LIMIT 1", [target.id]);
        if (!rows[0]) return json(null, 200);
        return json(buildBmiResponse(rows[0]));
      }

      const bmiRecent = path.match(/^\/api\/bmi\/recent\/(\d+)$/);
      if (bmiRecent && request.method === "GET") {
        const target = await getUser(env, Number(bmiRecent[1]));
        if (!target) return json({ message: "User not found" }, 404);
        if (!await accessible(env, actor, target)) return json({ message: "Access denied" }, 403);

        const limit = Math.min(100, Math.max(1, parseInt(url.searchParams.get("limit") || "10", 10) || 10));
        const [rows] = await query<Json[]>(env, `SELECT * FROM bmi_records WHERE user_id=? ORDER BY created_at DESC LIMIT ${limit}`, [target.id]);
        return json(rows.map(buildBmiResponse));
      }

      const bmiHistory = path.match(/^\/api\/bmi\/history\/(\d+)$/);
      if (bmiHistory && request.method === "GET") {
        const target = await getUser(env, Number(bmiHistory[1]));
        if (!target) return json({ message: "User not found" }, 404);
        if (!await accessible(env, actor, target)) return json({ message: "Access denied" }, 403);

        const [rows] = await query<Json[]>(env, "SELECT * FROM bmi_records WHERE user_id=? ORDER BY created_at DESC", [target.id]);
        return json(rows.map(buildBmiResponse));
      }

      // ── Vitals Records ──────────────────────────────────────────────────
      if (path === "/api/vitals/add" && request.method === "POST") {
        const { body: b } = await requestBody(request);
        const sys = b.bpSystolic != null ? Number(b.bpSystolic) : null;
        const dia = b.bpDiastolic != null ? Number(b.bpDiastolic) : null;
        const sugar = b.bloodSugar != null ? Number(b.bloodSugar) : null;
        const weight = b.weight != null ? Number(b.weight) : null;
        const hr = b.heartRate != null ? Number(b.heartRate) : null;
        const temp = b.temperature != null ? Number(b.temperature) : null;

        if (sys == null && dia == null && sugar == null && weight == null && hr == null && temp == null) {
          return json({ message: "At least one vital measurement is required" }, 400);
        }

        let db: any = null;
        try {
          db = await getDbConnection(env);
          const [ins] = await query<{ insertId: number }>(
            db,
            "INSERT INTO vital_records (user_id,bp_systolic,bp_diastolic,blood_sugar,weight,heart_rate,temperature,notes,recorded_at) VALUES (?,?,?,?,?,?,?,?,NOW())",
            [actor.id, sys, dia, sugar, weight, hr, temp, b.notes || null]
          );
          await query(
            db,
            "INSERT INTO activities (user_id,type,message,related_entity_type,related_entity_id,created_at) VALUES (?,?,?,?,?,NOW())",
            [actor.id, "VITALS_LOGGED", "Vitals logged successfully", "VITAL_RECORD", ins.insertId]
          );

          const [rows] = await query<Json[]>(db, "SELECT * FROM vital_records WHERE id=?", [ins.insertId]);
          return json(buildVitalResponse(rows[0]));
        } finally {
          if (db) await db.end();
        }
      }

      const vitalsLatest = path.match(/^\/api\/vitals\/latest\/(\d+)$/);
      if (vitalsLatest && request.method === "GET") {
        const target = await getUser(env, Number(vitalsLatest[1]));
        if (!target) return json({ message: "User not found" }, 404);
        if (!await accessible(env, actor, target)) return json({ message: "Access denied" }, 403);

        const [rows] = await query<Json[]>(env, "SELECT * FROM vital_records WHERE user_id=? ORDER BY recorded_at DESC LIMIT 1", [target.id]);
        if (!rows[0]) return json(null, 200);
        return json(buildVitalResponse(rows[0]));
      }

      const vitalsRecent = path.match(/^\/api\/vitals\/recent\/(\d+)$/);
      if (vitalsRecent && request.method === "GET") {
        const target = await getUser(env, Number(vitalsRecent[1]));
        if (!target) return json({ message: "User not found" }, 404);
        if (!await accessible(env, actor, target)) return json({ message: "Access denied" }, 403);

        const limit = Math.min(100, Math.max(1, parseInt(url.searchParams.get("limit") || "10", 10) || 10));
        const [rows] = await query<Json[]>(env, `SELECT * FROM vital_records WHERE user_id=? ORDER BY recorded_at DESC LIMIT ${limit}`, [target.id]);
        return json(rows.map(buildVitalResponse));
      }

      const vitalsHistory = path.match(/^\/api\/vitals\/history\/(\d+)$/);
      if (vitalsHistory && request.method === "GET") {
        const target = await getUser(env, Number(vitalsHistory[1]));
        if (!target) return json({ message: "User not found" }, 404);
        if (!await accessible(env, actor, target)) return json({ message: "Access denied" }, 403);

        const [rows] = await query<Json[]>(env, "SELECT * FROM vital_records WHERE user_id=? ORDER BY recorded_at DESC", [target.id]);
        return json(rows.map(buildVitalResponse));
      }

      const vitalsTrend = path.match(/^\/api\/vitals\/trend\/(\d+)$/);
      if (vitalsTrend && request.method === "GET") {
        const target = await getUser(env, Number(vitalsTrend[1]));
        if (!target) return json({ message: "User not found" }, 404);
        if (!await accessible(env, actor, target)) return json({ message: "Access denied" }, 403);

        const period = (url.searchParams.get("period") || "week").toLowerCase();
        const days = period === "month" ? 30 : 7;
        const [rows] = await query<Json[]>(
          env,
          `SELECT * FROM vital_records WHERE user_id=? AND recorded_at>=DATE_SUB(NOW(), INTERVAL ${days} DAY) ORDER BY recorded_at ASC`,
          [target.id]
        );
        return json(rows.map(buildVitalResponse));
      }

      const delVital = path.match(/^\/api\/vitals\/(\d+)$/);
      if (delVital && request.method === "DELETE") {
        const id = Number(delVital[1]);
        const [rows] = await query<Json[]>(env, "SELECT * FROM vital_records WHERE id=?", [id]);
        if (!rows[0]) return new Response(null, { status: 404, headers: cors });
        if (Number(rows[0].user_id) !== actor.id) return plain("Access denied", 403);
        await query(env, "DELETE FROM vital_records WHERE id=?", [id]);
        return new Response(null, { status: 204, headers: cors });
      }

      // ── Streaks ─────────────────────────────────────────────────────────
      const streaksMatch = path.match(/^\/api\/streaks\/(?:recalculate\/)?(\d+)$/);
      if (streaksMatch && (request.method === "GET" || request.method === "POST")) {
        const target = await getUser(env, Number(streaksMatch[1]));
        if (!target) return json({ message: "User not found" }, 404);
        if (!await accessible(env, actor, target)) return json({ message: "Access denied" }, 403);

        const [rows] = await query<Json[]>(env, "SELECT unlocked_badges FROM user_streaks WHERE user_id=? LIMIT 1", [target.id]);
        const priorKeys = String(rows[0]?.unlocked_badges || "").split(",").filter(Boolean);
        const now = Date.now();
        const zone = canonicalTimeZone(target.time_zone) || "UTC";
        const localNow = zonedParts(now, zone);
        const [dailyRows] = await query<Json[]>(env,
          `WITH ranked AS (
             SELECT o.local_date,o.state,
                    ROW_NUMBER() OVER (PARTITION BY o.medication_id,o.local_date,o.local_time
                      ORDER BY o.schedule_version DESC,o.id DESC) AS slot_rank
             FROM dose_occurrences o JOIN medications m ON m.id=o.medication_id
             WHERE o.user_id=? AND o.local_date<=?
               AND (o.local_date<? OR o.schedule_version=m.schedule_version)
           )
           SELECT DATE_FORMAT(local_date,'%Y-%m-%d') AS localDate,
                  COUNT(*) AS total,
                  SUM(state='TAKEN') AS taken,SUM(state='MISSED') AS missed,
                  SUM(state='SKIPPED') AS skipped,SUM(state='PENDING') AS pending
           FROM ranked WHERE slot_rank=1 GROUP BY local_date ORDER BY local_date`,
          [target.id, localNow.date, localNow.date]);
        // The scheduler materializes occurrences as they become due. Count
        // every scheduled slot not yet materialized, including an overdue slot
        // after a delayed scheduler run, before judging today as perfect.
        const [futureRows] = await query<Json[]>(env,
          `SELECT COUNT(*) AS n FROM medication_times mt JOIN medications m ON m.id=mt.medication_id
           WHERE m.user_id=? AND m.active=1 AND m.start_date<=? AND (m.end_date IS NULL OR m.end_date>=?)
             AND NOT EXISTS (SELECT 1 FROM dose_occurrences o WHERE o.medication_id=m.id
               AND o.schedule_version=m.schedule_version AND o.local_date=?
               AND TIME_FORMAT(o.local_time,'%H:%i')=TIME_FORMAT(mt.time_of_day,'%H:%i'))`,
          [target.id, localNow.date, localNow.date, localNow.date]);
        const daily = dailyRows.map(row => ({
          localDate: String(row.localDate), total: Number(row.total), taken: Number(row.taken),
          missed: Number(row.missed), skipped: Number(row.skipped), pending: Number(row.pending), unknown: 0
        } as DayCounts));
        // Archived evidence survives the medication's cascading delete. Rows
        // still present in the live ledger are excluded to avoid double credit.
        let archived: Json[] = [];
        try { [archived] = await query<Json[]>(env,
          `SELECT DATE_FORMAT(h.local_date,'%Y-%m-%d') AS localDate,COUNT(*) AS total,
                  SUM(h.final_state='TAKEN') AS taken,SUM(h.final_state='MISSED') AS missed,
                  SUM(h.final_state='SKIPPED') AS skipped,SUM(h.final_state='PENDING') AS unknown
           FROM streak_dose_history h LEFT JOIN dose_occurrences o ON o.id=h.source_occurrence_id
           WHERE h.user_id=? AND h.local_date<=? AND o.id IS NULL GROUP BY h.local_date`,
          [target.id, localNow.date]); }
        catch (error) { if (!optionalTableMissing(error, "streak_dose_history")) throw error; }
        for (const row of archived) {
          let date = daily.find(day => day.localDate === row.localDate);
          if (!date) { date = { localDate: String(row.localDate), total: 0, taken: 0, missed: 0, skipped: 0, pending: 0, unknown: 0 }; daily.push(date); }
          date.total += Number(row.total); date.taken += Number(row.taken);
          date.missed += Number(row.missed); date.skipped += Number(row.skipped);
          date.unknown = (date.unknown || 0) + Number(row.unknown);
        }
        const future = Number(futureRows[0]?.n || 0);
        if (future) {
          let todayRow = daily.find(row => row.localDate === localNow.date);
          if (!todayRow) { todayRow = { localDate: localNow.date, total: 0, taken: 0, missed: 0, skipped: 0, pending: 0, unknown: 0 }; daily.push(todayRow); }
          todayRow.total += future; todayRow.pending += future;
        }
        const result = calculateStreak(daily, zone, now, priorKeys);
        const todayCounts = daily.find(day => day.localDate === localNow.date);
        const todayProgress = { total: todayCounts?.total || 0, taken: todayCounts?.taken || 0,
          missed: todayCounts?.missed || 0, skipped: todayCounts?.skipped || 0,
          pending: todayCounts?.pending || 0, unknown: todayCounts?.unknown || 0 };
        await query(env,
          `INSERT INTO user_streaks (user_id,current_streak,longest_streak,last_perfect_date,unlocked_badges,updated_at)
           VALUES (?,?,?,?,?,NOW()) ON DUPLICATE KEY UPDATE current_streak=VALUES(current_streak),
           longest_streak=VALUES(longest_streak),last_perfect_date=VALUES(last_perfect_date),
           unlocked_badges=VALUES(unlocked_badges),updated_at=NOW()`,
          [target.id, result.currentStreak, result.longestStreak, result.lastTakenDate, result.earnedKeys.join(",")]);
        const newlyUnlockedBadge = result.earnedKeys.find(key => !priorKeys.includes(key)) || null;
        return json({ ...result, todayProgress, newlyUnlockedBadge, perfectDaysCount: result.currentStreak });
      }

      // ── Activities ──────────────────────────────────────────────────────
      const actRecent = path.match(/^\/api\/activities\/recent\/(\d+)$/);
      if (actRecent && request.method === "GET") {
        const target = await getUser(env, Number(actRecent[1]));
        if (!target) return json({ message: "User not found" }, 400);
        const ownActivity = actor.id === target.id;
        const shareSchedule = !ownActivity && await accessible(env, actor, target, "viewMedicationSchedule");
        const shareAdherence = !ownActivity && await accessible(env, actor, target, "viewAdherenceHistory");
        if (!ownActivity && !shareSchedule && !shareAdherence) return json({ message: "Access denied" }, 403);

        const limit = Math.min(100, Math.max(1, parseInt(url.searchParams.get("limit") || "10", 10) || 10));
        let rows: Json[] = [];
        try {
          const [r] = await query<Json[]>(
            env,
            `SELECT id, user_id AS userId, type, message, related_entity_type AS relatedEntityType, related_entity_id AS relatedEntityId, created_at AS createdAt FROM activities WHERE user_id=? ${ownActivity ? "" : `AND type IN (${[
              ...(shareSchedule ? ["'MEDICINE_ADDED'", "'MEDICINE_RESCHEDULED'", "'MEDICINE_DELETED'"] : []),
              ...(shareAdherence ? ["'DOSE_TAKEN'", "'DOSE_MISSED'", "'DOSE_SKIPPED'"] : [])
            ].join(",")})`} ORDER BY created_at DESC LIMIT ${limit}`,
            [target.id]
          );
          rows = r;
        } catch (err) {
          console.error("Error querying recent activities:", err);
          rows = [];
        }
        return json(rows);
      }

      const actAll = path.match(/^\/api\/activities\/all\/(\d+)$/);
      if (actAll && request.method === "GET") {
        const target = await getUser(env, Number(actAll[1]));
        if (!target) return json({ message: "User not found" }, 400);
        if (!await accessible(env, actor, target)) return json({ message: "Access denied" }, 403);

        let rows: Json[] = [];
        try {
          const [r] = await query<Json[]>(
            env,
            "SELECT id, user_id AS userId, type, message, related_entity_type AS relatedEntityType, related_entity_id AS relatedEntityId, created_at AS createdAt FROM activities WHERE user_id=? ORDER BY created_at DESC",
            [target.id]
          );
          rows = r;
        } catch (err) {
          console.error("Error querying all activities:", err);
          rows = [];
        }
        return json(rows);
      }

      // ── User Profile & Security ─────────────────────────────────────────
      if (path === "/api/user/language" && request.method === "PUT") {
        const { body } = await requestBody(request);
        if (typeof body.language !== "string" || !LANGUAGE_CODES.has(body.language))
          return json({ message: "Unsupported language" }, 400);
        try {
          await query(env, "UPDATE users SET language_code=?,updated_at=UTC_TIMESTAMP(3) WHERE id=?", [body.language, actor.id]);
        } catch (error) {
          if (error && typeof error === "object" && "code" in error && error.code === "ER_BAD_FIELD_ERROR")
            return json({ code: "LANGUAGE_MIGRATION_REQUIRED", message: "Language preference is not available until the database migration is applied." }, 503);
          throw error;
        }
        return json({ language: body.language });
      }
      const profile = path.match(/^\/api\/user\/profile\/(\d+)$/);
      if (profile) {
        const target = await getUser(env, Number(profile[1]));
        if (!target) return plain("User not found", 404);
        if (!await accessible(env, actor, target)) return plain("Access denied", 403);
        if (request.method === "GET") {
          const { password_hash, ...safe } = target;
          const dobStr = safe.dob ? safeIsoDate(safe.dob) : null;
          return json({ ...safe, dob: dobStr, patientEmail: target.patient_email, emergencyContact: target.emergency_contact, acceptedTerms: Boolean(target.accepted_terms), timeZone: target.time_zone ?? null, language: accountLanguage(target.language_code), languageSyncAvailable: Object.hasOwn(target, "language_code") });
        }
        if (request.method === "PUT") {
          const { body: b } = await requestBody(request);
          const dobVal = b.dob ? String(b.dob).slice(0, 10) : null;
          await query(
            env,
            "UPDATE users SET name=?,phone=?,dob=?,gender=?,emergency_contact=?,updated_at=NOW() WHERE id=?",
            [b.name ?? target.name, b.phone ?? null, dobVal, b.gender ?? null, b.emergencyContact ?? null, target.id]
          );
          const { password_hash, ...safe } = (await getUser(env, target.id))!;
          const dobStr = safe.dob ? safeIsoDate(safe.dob) : null;
          return json({ ...safe, dob: dobStr, patientEmail: safe.patient_email, emergencyContact: safe.emergency_contact, acceptedTerms: Boolean(safe.accepted_terms), timeZone: safe.time_zone ?? null, language: accountLanguage(safe.language_code), languageSyncAvailable: Object.hasOwn(safe, "language_code") });
        }
      }

      const password = path.match(/^\/api\/user\/change-password\/(\d+)$/);
      if (password && request.method === "POST") {
        if (actor.id !== Number(password[1])) return plain("Access denied", 403);
        const { body: b } = await requestBody(request);
        if (!await bcrypt.compare(String(b.currentPassword ?? ""), actor.password_hash)) return json({ message: "Current password is incorrect" }, 400);
        if (String(b.newPassword ?? "").length < 8) return json({ message: "Password must be at least 8 characters" }, 400);
        await query(env, "UPDATE users SET password_hash=?,auth_version=auth_version+1,updated_at=UTC_TIMESTAMP(3) WHERE id=?", [await bcrypt.hash(String(b.newPassword), 10), actor.id]);
        return json({ message: "Password changed successfully. Sign in again on all devices." });
      }

      return json({ message: "Not found" }, 404);
    } catch (e) {
      const duration = Date.now() - startTime;
      if (path.startsWith('/api/auth/') || /^\/api\/user\/change-password\//.test(path)) {
        const code = (e && typeof e === 'object' && 'code' in e && typeof e.code === 'string' && /^ER_[A-Z0-9_]+$/.test(e.code)) ? e.code : undefined;
        console.error('[Auth] Request failed', code || 'unexpected');
        return json({ message: "Internal server error" }, 500);
      }
      console.error("DoseBuddy Worker error", { method: request.method, path, durationMs: duration, code: e && typeof e === "object" && "code" in e ? String(e.code) : "unexpected" });
      return json({ message: "Internal server error" }, 500);
    }
  },

  async queue(batch: MessageBatch<ReminderDispatchJob>, env: Env): Promise<void> {
    for (const message of batch.messages) {
      const job = message.body;
      try {
        if (job.kind === "water") {
          await this.processWaterReminders(env, new Date(), job);
        } else if (job.kind === "dose") {
          const db = await getDbConnection(env);
          try {
            const [rows] = await query<any[]>(db,
              `SELECT o.id AS occurrence_id,o.medication_id,o.user_id,o.schedule_version,
                      DATE_FORMAT(o.local_date,'%Y-%m-%d') AS local_date,
                      TIME_FORMAT(o.local_time,'%H:%i') AS time_str,o.scheduled_at_utc,o.snooze_until,
                      m.name AS medication_name,m.dosage
               FROM dose_occurrences o JOIN medications m ON m.id=o.medication_id
               WHERE o.id=? AND o.user_id=m.user_id`, [job.occurrenceId]);
            if (!rows.length) await finalizeDelivery(db, job.claim, "OBSOLETE");
            else await this.sendDoseNotification(env, db,
              { ...rows[0], event_type: job.claim.eventId.startsWith("MISSED:") ? "MISSED" : "REMINDER" },
              job.subscriptionId, job.claim);
          } finally { await db.end(); }
        }
        message.ack();
      } catch {
        // A failed queue invocation retries without exposing notification data
        // in logs. Database claim leases also recover interrupted dispatches.
        console.error("[DoseBuddy Queue] Reminder dispatch failed", { kind: job?.kind || "unknown" });
        message.retry({ delaySeconds: 60 });
      }
    }
  },

  async scheduled(event: ScheduledEvent, env: Env, ctx: ExecutionContext): Promise<void> {
    // scheduledTime is the nominal trigger time and can be older than the
    // actual invocation when the platform is delayed. Use execution time so
    // late runs classify past-grace doses as MISSED instead of REMINDER.
    const now = new Date();
    // Keep these queues isolated and run them together. Sequential awaits meant
    // a slow push for an earlier medicine could consume the Cron run before
    // water reminders or retry recovery even started. Occurrence and per-device
    // delivery claims make concurrent discovery safe and idempotent.
    const jobs: Array<[string, () => Promise<void>]> = [
      ["Due-reminder processing failed", () => this.processDueReminders(env, now)],
      ["Missed-dose processing failed", () => this.processMissedDoses(env, now)],
      ["Emergency retry processing failed", () => this.processEmergencyRetries(env)],
      ["Emergency location expiration failed", async () => { const db = await getDbConnection(env); try { await expireEmergencyLocations(db); } finally { await db.end(); } }],
      ["Water reminders unavailable", () => this.processWaterReminders(env, now)]
    ];
    await Promise.all(jobs.map(async ([label, run]) => {
      try { await run(); }
      catch (error) { console.error(`[DoseBuddy Cron] ${label}:`, error instanceof Error ? error.message : "unknown"); }
    }));
  },

  async processWaterReminders(env: Env, now: Date, queued?: Extract<ReminderDispatchJob, { kind: "water" }>): Promise<void> {
    if (!env.VAPID_PUBLIC_KEY || !env.VAPID_PRIVATE_KEY || !env.VAPID_EMAIL) return;
    let candidates: Json[];
    try {
      // Recover expired claims with a bounded retry. Stable event identity and
      // service-worker receipt deduplication make an ambiguous push retry safe.
      if (!queued) await query(env, `UPDATE water_reminder_dispatches
        SET outcome='FAILED',
            next_attempt_at=IF(attempt_count<3,IF(dispatch_started_at IS NULL,UTC_TIMESTAMP(3),DATE_ADD(UTC_TIMESTAMP(3),INTERVAL 5 MINUTE)),NULL),
            lease_expires_at=NULL
        WHERE outcome='CLAIMED' AND lease_expires_at<=UTC_TIMESTAMP(3)`);
      [candidates] = await query<Json[]>(env,
        `SELECT p.user_id,p.daily_goal_ml,p.clinician_limit,p.reminders_enabled,p.interval_minutes,
           TIME_FORMAT(p.wake_start,'%H:%i') AS wake_start,TIME_FORMAT(p.wake_end,'%H:%i') AS wake_end,
           TIME_FORMAT(p.quiet_start,'%H:%i') AS quiet_start,TIME_FORMAT(p.quiet_end,'%H:%i') AS quiet_end,
           DATE_FORMAT(p.paused_local_date,'%Y-%m-%d') AS paused_local_date,
           DATE_FORMAT(p.snoozed_until,'%Y-%m-%dT%H:%i:%s.%fZ') AS snoozed_until,u.time_zone,u.language_code
         FROM water_intake_preferences p JOIN users u ON u.id=p.user_id
         WHERE p.reminders_enabled=1 AND p.clinician_limit=0 AND u.time_zone IS NOT NULL
           ${queued ? "AND p.user_id=?" : ""}
         ORDER BY p.user_id`, queued ? [queued.userId] : []);
    } catch (error) { if (waterSchemaMissing(error)) return; throw error; }
    const dueCandidates: Array<{ row: Json; due: NonNullable<ReturnType<typeof waterReminderSlot>> }> = [];
    for (const row of candidates) {
      const due = waterReminderSlot(now, row.time_zone, {
        remindersEnabled: Boolean(row.reminders_enabled), clinicianLimit: Boolean(row.clinician_limit),
        pausedLocalDate: row.paused_local_date, intervalMinutes: Number(row.interval_minutes),
        wakeStart: row.wake_start, wakeEnd: row.wake_end, quietStart: row.quiet_start, quietEnd: row.quiet_end,
        snoozedUntil: row.snoozed_until
      }, WATER_REMINDER_DELIVERY_WINDOW_MS);
      if (due && (!queued || (due.localDate === queued.localDate && due.slot === queued.slot)))
        dueCandidates.push({ row, due });
    }
    if (!dueCandidates.length) return;
    const totals = new Map<string, number>();
    const subscriptionsByUser = new Map<number, Json[]>();
    try {
      for (let start = 0; start < dueCandidates.length; start += 200) {
        const chunk = dueCandidates.slice(start, start + 200);
        const [totalRows] = await query<Json[]>(env,
          `SELECT user_id,DATE_FORMAT(local_date,'%Y-%m-%d') AS local_date,SUM(amount_ml) AS totalMl
           FROM water_intake_entries WHERE (user_id,local_date) IN (${chunk.map(() => "(?,?)").join(",")})
           GROUP BY user_id,local_date`, chunk.flatMap(({ row, due }) => [row.user_id, due.localDate]));
        for (const total of totalRows) totals.set(`${total.user_id}:${total.local_date}`, Number(total.totalMl || 0));
        const userIds = [...new Set(chunk.map(({ row }) => Number(row.user_id)))];
        const [subscriptions] = await query<Json[]>(env,
          `SELECT id,user_id,subscription_data FROM push_subscriptions WHERE user_id IN (${userIds.map(() => "?").join(",")}) AND active=1${queued ? " AND id=?" : ""}`,
          queued ? [...userIds, queued.subscriptionId] : userIds);
        for (const subscription of subscriptions) {
          const id = Number(subscription.user_id);
          const list = subscriptionsByUser.get(id) || [];
          list.push(subscription);
          subscriptionsByUser.set(id, list);
        }
      }
    } catch (error) { if (waterSchemaMissing(error)) return; throw error; }
    for (const { row, due } of dueCandidates) {
      try {
        if ((totals.get(`${row.user_id}:${due.localDate}`) || 0) >= Number(row.daily_goal_ml)) continue;
        const expiresAt = waterReminderExpiresAt(due.localDate, due.slot, String(row.time_zone));
        const newSendAllowed = now.getTime() - (expiresAt - WATER_REMINDER_DELIVERY_WINDOW_MS) <= WATER_NEW_SEND_GRACE_MS;
        const expiresAtSql = mysqlDateTime(new Date(expiresAt));
        for (const subscription of subscriptionsByUser.get(Number(row.user_id)) || []) {
          if (Math.floor((expiresAt - Date.now()) / 1000) <= 0) break;
          const [claim] = queued ? [{ affectedRows: 1 }] : !newSendAllowed ? [{ affectedRows: 0 }] : await query<Json>(env,
            `INSERT IGNORE INTO water_reminder_dispatches (user_id,subscription_id,local_date,local_time,lease_expires_at)
             SELECT p.user_id,?,?,?,DATE_ADD(UTC_TIMESTAMP(3),INTERVAL 2 MINUTE) FROM water_intake_preferences p
             WHERE p.user_id=? AND p.reminders_enabled=1 AND p.clinician_limit=0
               AND (p.snoozed_until IS NULL OR p.snoozed_until<=UTC_TIMESTAMP(3))
               AND (p.paused_local_date IS NULL OR p.paused_local_date<>?)`,
            [subscription.id, due.localDate, due.slot, row.user_id, due.localDate]);
          let claimed = Number(claim.affectedRows) === 1;
          if (!claimed && !queued) {
            const [retry] = await query<Json>(env,
              `UPDATE water_reminder_dispatches SET outcome='CLAIMED',attempt_count=attempt_count+1,
                 next_attempt_at=NULL,dispatch_started_at=NULL,lease_expires_at=DATE_ADD(UTC_TIMESTAMP(3),INTERVAL 2 MINUTE)
               WHERE user_id=? AND subscription_id=? AND local_date=? AND local_time=?
                 AND outcome='FAILED' AND next_attempt_at<=UTC_TIMESTAMP(3) AND attempt_count<3`,
              [row.user_id, subscription.id, due.localDate, due.slot]);
            claimed = Number(retry.affectedRows) === 1;
          }
          if (!claimed) continue;
          const identity = [row.user_id, subscription.id, due.localDate, due.slot];
          if (env.REMINDER_DISPATCH_QUEUE && !env.TEST_PUSH_SENDER && !queued) {
            try {
              await env.REMINDER_DISPATCH_QUEUE.send({ kind: "water", userId: Number(row.user_id),
                subscriptionId: Number(subscription.id), localDate: due.localDate, slot: due.slot });
            } catch {
              await query(env, `UPDATE water_reminder_dispatches SET outcome='FAILED',next_attempt_at=UTC_TIMESTAMP(3),
                lease_expires_at=NULL WHERE user_id=? AND subscription_id=? AND local_date=? AND local_time=?
                  AND outcome='CLAIMED' AND dispatch_started_at IS NULL`, identity);
              console.error("[Water] Could not queue device delivery");
            }
            continue;
          }
          try {
            const pushConfig = vapidConfig(env);
            const pushSubscription = JSON.parse(subscription.subscription_data) as PushSubscriptionData;
            const [started] = await query<Json>(env,
              `UPDATE water_reminder_dispatches d
                 JOIN water_intake_preferences p ON p.user_id=d.user_id
                 JOIN push_subscriptions s ON s.id=d.subscription_id
               SET d.dispatch_started_at=UTC_TIMESTAMP(3)
               WHERE d.user_id=? AND d.subscription_id=? AND d.local_date=? AND d.local_time=?
                 AND d.outcome='CLAIMED' AND d.dispatch_started_at IS NULL AND d.lease_expires_at>UTC_TIMESTAMP(3)
                 AND p.reminders_enabled=1 AND p.clinician_limit=0
                 AND (p.snoozed_until IS NULL OR p.snoozed_until<=UTC_TIMESTAMP(3))
                 AND (p.paused_local_date IS NULL OR p.paused_local_date<>d.local_date)
                 AND (SELECT COALESCE(SUM(w.amount_ml),0) FROM \`water_intake_entries\` w
                      WHERE w.user_id=d.user_id AND w.local_date=d.local_date)<p.daily_goal_ml
                 AND s.active=1`, identity);
            if (Number(started.affectedRows) !== 1) continue;
            const ttl = Math.min(1800, Math.floor((expiresAt - Date.now()) / 1000));
            if (ttl <= 0) {
              await query(env, `UPDATE water_reminder_dispatches SET outcome='FAILED',next_attempt_at=NULL,
                lease_expires_at=NULL WHERE user_id=? AND subscription_id=? AND local_date=? AND local_time=? AND outcome='CLAIMED'`, identity);
              continue;
            }
            const result = await (env.TEST_PUSH_SENDER ?? sendWebPush)(pushSubscription,
              { title: serverText("notifications.waterTitle", row.language_code),
                body: serverText("notifications.waterBody", row.language_code),
                tag: `dosebuddy-water-${due.localDate}-${due.slot}`,
                data: { type: "water-reminder", notificationId: `water-${row.user_id}-${subscription.id}-${due.localDate}-${due.slot}`, url: "/", expiresAt } },
              pushConfig, undefined, { ttl, urgency: "high" });
            if (result.expired) await query(env, "UPDATE push_subscriptions SET active=0 WHERE id=?", [subscription.id]);
            await query(env, `UPDATE water_reminder_dispatches SET outcome=?,provider_status=?,
              next_attempt_at=IF(?=1 AND attempt_count<3 AND DATE_ADD(UTC_TIMESTAMP(3),INTERVAL 5 MINUTE)<?,
                DATE_ADD(UTC_TIMESTAMP(3),INTERVAL 5 MINUTE),NULL),lease_expires_at=NULL
              WHERE user_id=? AND subscription_id=? AND local_date=? AND local_time=? AND outcome='CLAIMED'`,
              [result.ok ? "SENT" : "FAILED", result.status, result.retryable ? 1 : 0, expiresAtSql, ...identity]);
          } catch {
            // A stable notification ID lets the service worker suppress normal
            // duplicate display if the provider accepted a timed-out request.
            await query(env, `UPDATE water_reminder_dispatches SET outcome='FAILED',
              next_attempt_at=IF(attempt_count<3 AND DATE_ADD(UTC_TIMESTAMP(3),INTERVAL 5 MINUTE)<?,
                DATE_ADD(UTC_TIMESTAMP(3),INTERVAL 5 MINUTE),NULL),lease_expires_at=NULL
              WHERE user_id=? AND subscription_id=? AND local_date=? AND local_time=? AND outcome='CLAIMED'`,
              [expiresAtSql, ...identity]);
          }
        }
      } catch (error) { if (!waterSchemaMissing(error)) console.warn("[Water] Reminder processing failed"); }
    }
  },

  async processEmergencyRetries(env: Env): Promise<void> {
    let due: Json[];
    try {
      [due] = await query<Json[]>(env, `SELECT e.id,e.user_id,u.name
        FROM emergency_events e JOIN users u ON u.id=e.user_id
        WHERE e.status='ACTIVE' AND e.sharing_expires_at>UTC_TIMESTAMP(3) AND
          (EXISTS (SELECT 1 FROM emergency_delivery_attempts a WHERE a.event_id=e.id AND a.outcome='RETRY' AND a.next_attempt_at<=UTC_TIMESTAMP(3) AND a.attempt_count<3)
           OR EXISTS (SELECT 1 FROM emergency_email_attempts m WHERE m.event_id=e.id AND m.outcome='RETRY' AND m.next_attempt_at<=UTC_TIMESTAMP(3) AND m.attempt_count<3))
        ORDER BY e.created_at LIMIT 20`);
    } catch (error) {
      if (optionalTableMissing(error, "emergency_delivery_attempts") || optionalTableMissing(error, "emergency_events") || optionalTableMissing(error, "emergency_email_attempts")) return;
      throw error;
    }
    for (const row of due) {
      const db = await getDbConnection(env);
      try {
        await dispatchEmergencyEvent(db, { eventId: String(row.id), patientId: Number(row.user_id),
          patientName: String(row.name || "A linked person"), frontendOrigin: DEFAULT_FRONTEND_ORIGIN,
          config: () => vapidConfig(env),
          push: (subscription, payload, config) => (env.TEST_PUSH_SENDER ?? sendWebPush)(subscription, payload, config,
            (input, init) => fetch(input, { ...init, signal: AbortSignal.timeout(5000) })),
          email: message => env.TEST_DB_FACTORY
            ? env.TEST_EMERGENCY_EMAIL_SENDER ? env.TEST_EMERGENCY_EMAIL_SENDER(message) : Promise.reject(new Error("Test email sender missing"))
            : sendEmail(env, message) });
      } catch (error) { console.warn("[Emergency] Retry failed", error instanceof Error ? error.message : "unknown"); }
      finally { await db.end(); }
    }
  },

  async processDueReminders(env: Env, now: Date): Promise<void> {
    const [dueRows] = await query<any[]>(env,
      `SELECT m.id AS medication_id,m.user_id,m.name AS medication_name,m.dosage,m.start_date,m.end_date,
              m.schedule_version,(SELECT MAX(a.created_at) FROM activities a WHERE a.user_id=m.user_id AND a.related_entity_type='MEDICATION' AND a.related_entity_id=m.id AND a.type IN ('MEDICINE_ADDED','MEDICINE_RESCHEDULED')) AS schedule_effective_at,u.time_zone,TIME_FORMAT(mt.time_of_day,'%H:%i') AS time_str
       FROM medications m JOIN medication_times mt ON mt.medication_id=m.id JOIN users u ON u.id=m.user_id
       WHERE m.active=1 AND u.time_zone IS NOT NULL`);
    const candidates = occurrencesThroughInstant(dueRows.map(dose => ({
      ...dose,
      start_date: mysqlDate(dose.start_date),
      end_date: mysqlDate(dose.end_date)
    })), now);
    if (!candidates.length) return;
    // The reconciliation window includes yesterday so an outage can be caught
    // up, but a completed occurrence must not consume TiDB/Worker subrequests
    // on every minute's Cron. Read the existing states in batches once, then
    // leave terminal rows and overdue PENDING rows to the missed-dose job.
    const existingStates = new Map<string, string>();
    const medicationIds = [...new Set(candidates.map(item => Number(item.row.medication_id)))];
    const localDates = candidates.map(item => item.localDate).sort();
    for (let start = 0; start < medicationIds.length; start += 200) {
      const ids = medicationIds.slice(start, start + 200);
      const [occurrences] = await query<any[]>(env,
        `SELECT medication_id,schedule_version,DATE_FORMAT(local_date,'%Y-%m-%d') AS local_date,
                TIME_FORMAT(local_time,'%H:%i') AS local_time,state
         FROM dose_occurrences WHERE medication_id IN (${ids.map(() => "?").join(",")})
           AND local_date BETWEEN ? AND ?`, [...ids, localDates[0], localDates[localDates.length - 1]]);
      for (const occurrence of occurrences) {
        existingStates.set(`${occurrence.medication_id}:${occurrence.schedule_version}:${occurrence.local_date}:${occurrence.local_time}`, String(occurrence.state));
      }
    }
    for (const scheduled of candidates) {
      const state = existingStates.get(`${scheduled.row.medication_id}:${scheduled.row.schedule_version}:${scheduled.localDate}:${scheduled.localTime}`);
      if (state === "TAKEN" || state === "SKIPPED" || state === "MISSED" ||
          (state === "PENDING" && now.getTime() - scheduled.scheduledAtUtc.getTime() >= DOSE_GRACE_MS)) continue;
      const db = await getDbConnection(env);
      try {
        const dose: any = {
          ...scheduled.row,
          localDate: scheduled.localDate,
          localTime: scheduled.localTime,
          scheduledAtUtc: scheduled.scheduledAtUtc
        };
        const delivery = await transact(db, async () => {
          const occurrenceId = await upsertOccurrence(db, {
            medicationId: Number(dose.medication_id), userId: Number(dose.user_id), scheduleVersion: Number(dose.schedule_version),
            localDate: scheduled.localDate, localTime: scheduled.localTime, scheduledAtUtc: mysqlDateTime(scheduled.scheduledAtUtc)
          });
          const occurrenceDose: any = {
            ...dose,
            occurrence_id: occurrenceId,
            local_date: scheduled.localDate,
            time_str: scheduled.localTime,
            scheduled_at_utc: mysqlDateTime(scheduled.scheduledAtUtc),
            event_type: scheduled.eventType
          };

          // Preserve legacy TAKEN history that predates dose_occurrences. This
          // prevents a reconciliation run after migration from turning an old
          // intake row into a false reminder or missed dose.
          const [existingLogs] = await query<Json[]>(db,
            "SELECT status FROM intake_logs WHERE marker_user_id=? AND medication_id=? AND date=? AND TIME_FORMAT(time,'%H:%i')=?",
            [dose.user_id, dose.medication_id, scheduled.localDate, scheduled.localTime]);
          if (existingLogs.some(row => String(row.status || "").toUpperCase() === "TAKEN")) {
            await preserveLegacyTakenOccurrence(db, occurrenceId);
            return null;
          }
          if (existingLogs.some(row => String(row.status || "").toUpperCase() === "SKIPPED")) {
            await preserveLegacySkippedOccurrence(db, occurrenceId);
            return null;
          }
          try {
            const [snoozeRows] = await query<any[]>(db, "SELECT snooze_until FROM dose_occurrences WHERE id=?", [occurrenceId]);
            occurrenceDose.snooze_until = safeIsoDateTime(snoozeRows[0]?.snooze_until);
          } catch (error) {
            if (!columnMissing(error, "snooze_until")) throw error;
          }
          const eventType = doseDeadlineReached(scheduled.scheduledAtUtc, now.getTime(), occurrenceDose.snooze_until)
            ? "MISSED" : "REMINDER";
          occurrenceDose.event_type = eventType;
          if (eventType === "MISSED") {
            return await recordMissedOccurrence(db, occurrenceDose) ? occurrenceDose : null;
          }
          // Do not create a delivery claim while Snooze is active. A claim
          // rejected by revalidation would be marked OBSOLETE and could not
          // deliver the intended wake-up reminder later.
          if (occurrenceDose.snooze_until && Date.parse(occurrenceDose.snooze_until) > now.getTime()) return null;
          return occurrenceDose;
        });
        if (delivery) await this.sendDoseNotification(env, db, delivery);
      } catch (error) {
        // A bad occurrence or one transient database/provider failure must not
        // prevent later medicine slots from being discovered in this Cron run.
        const code = error && typeof error === "object" && "code" in error &&
          typeof error.code === "string" && /^ER_[A-Z0-9_]+$/.test(error.code) ? error.code : "unexpected";
        console.error("[DoseBuddy Cron] Due reminder failed", { code });
      } finally {
        try { await db.end(); }
        catch { console.error("[DoseBuddy Cron] Due reminder cleanup failed"); }
      }
    }
  },

  async processMissedDoses(env: Env, now: Date): Promise<void> {
    // Product grace period is one hour. Cron runs every minute, so the
    // observed transition can be up to roughly one scheduler interval late.
    const cutoff = mysqlDateTime(new Date(now.getTime() - DOSE_GRACE_MS));
    const [rows] = await query<any[]>(env,
        `SELECT o.id AS occurrence_id,o.medication_id,o.user_id,o.schedule_version,
                DATE_FORMAT(o.local_date,'%Y-%m-%d') AS local_date,TIME_FORMAT(o.local_time,'%H:%i') AS time_str,
                o.scheduled_at_utc,m.name AS medication_name,m.dosage
         FROM dose_occurrences o JOIN medications m ON m.id=o.medication_id
         WHERE o.state='PENDING' AND o.scheduled_at_utc<=? AND m.active=1
           AND o.schedule_version=m.schedule_version AND o.local_date BETWEEN m.start_date AND m.end_date
           AND EXISTS (SELECT 1 FROM medication_times mt WHERE mt.medication_id=m.id AND TIME_FORMAT(mt.time_of_day,'%H:%i')=TIME_FORMAT(o.local_time,'%H:%i'))`, [cutoff]);
    for (const dose of rows) {
      const db = await getDbConnection(env);
      let transitioned = false;
      try {
        transitioned = await transact(db, () => recordMissedOccurrence(db, dose));
        if (transitioned) await this.sendDoseNotification(env, db, { ...dose, event_type: "MISSED" });
      } catch (error) {
        console.error(`[DoseBuddy Cron] Failed missed transition for occurrence ${dose.occurrence_id}:`, error instanceof Error ? error.message : "unknown");
      } finally {
        await db.end();
      }
    }

    // Recover transitions that committed but never reached claim creation (for
    // example, if reading subscriptions failed immediately after commit). This
    // is an outbox-style reconciliation over the MISSED ledger and active
    // subscriptions; the delivery claim table still provides dedupe and retry.
    await this.recoverUndispatchedMissedDoses(env);
    await this.recoverExpiredClaims(env);
    await this.processCaregiverMissedAlerts(env, now);
    const [retryRows] = await query<any[]>(env,
      `SELECT DISTINCT o.id AS occurrence_id,o.medication_id,o.user_id,o.schedule_version,
              DATE_FORMAT(o.local_date,'%Y-%m-%d') AS local_date,TIME_FORMAT(o.local_time,'%H:%i') AS time_str,
              o.scheduled_at_utc,m.name AS medication_name,m.dosage,a.event_type
       FROM push_delivery_attempts a JOIN dose_occurrences o ON o.id=a.occurrence_id JOIN medications m ON m.id=o.medication_id
       WHERE a.outcome='RETRY' AND a.next_attempt_at<=NOW()`);
    for (const dose of retryRows) {
      const db = await getDbConnection(env);
      try { await this.sendDoseNotification(env, db, dose); } finally { await db.end(); }
    }
  },

  async processCaregiverMissedAlerts(env: Env, now: Date): Promise<void> {
    const cutoff = mysqlDateTime(new Date(now.getTime() - 30 * 60_000));
    const oldestUseful = mysqlDateTime(new Date(now.getTime() - 2 * 60 * 60_000));
    let candidates: any[];
    try {
      await query(env, `UPDATE caregiver_alert_attempts SET outcome=IF(dispatch_started_at IS NULL,'RETRY','UNCERTAIN'),
        next_attempt_at=IF(dispatch_started_at IS NULL,NOW(3),NULL),error_category='worker-lease-expired'
        WHERE outcome='CLAIMED' AND lease_expires_at<=NOW(3)`);
      const [rows] = await query<any[]>(env,
        `SELECT o.id AS occurrence_id,o.user_id,r.id AS relationship_id,r.caregiver_user_id,ps.id AS subscription_id,ps.subscription_data,u.language_code
         FROM dose_occurrences o JOIN medications m ON m.id=o.medication_id
         JOIN caregiver_relationships r ON r.patient_id=o.user_id AND r.status='ACTIVE' AND r.receive_missed_dose_alerts=1
         JOIN push_subscriptions ps ON ps.user_id=r.caregiver_user_id AND ps.active=1
         JOIN users u ON u.id=r.caregiver_user_id
         WHERE o.state='MISSED' AND o.scheduled_at_utc<=? AND o.scheduled_at_utc>? AND m.active=1 AND o.schedule_version=m.schedule_version
           AND o.local_date BETWEEN m.start_date AND m.end_date
           AND NOT EXISTS (SELECT 1 FROM activities activation WHERE activation.user_id=m.user_id AND activation.related_entity_type='MEDICATION' AND activation.related_entity_id=m.id AND activation.type IN ('MEDICINE_ADDED','MEDICINE_RESCHEDULED') AND activation.created_at>o.scheduled_at_utc)
           AND EXISTS (SELECT 1 FROM medication_times mt WHERE mt.medication_id=m.id AND TIME_FORMAT(mt.time_of_day,'%H:%i')=TIME_FORMAT(o.local_time,'%H:%i'))
           AND (NOT EXISTS (SELECT 1 FROM caregiver_alert_attempts a WHERE a.event_key=CONCAT('missed-',o.id)
             AND a.relationship_id=r.id AND a.subscription_id=ps.id)
             OR EXISTS (SELECT 1 FROM caregiver_alert_attempts a WHERE a.event_key=CONCAT('missed-',o.id)
             AND a.relationship_id=r.id AND a.subscription_id=ps.id AND a.outcome='RETRY' AND a.next_attempt_at<=NOW(3) AND a.attempt_count<3))`, [cutoff, oldestUseful]);
      candidates = Array.isArray(rows) ? rows : [];
    } catch (err) {
      if (optionalTableMissing(err, "caregiver_alert_attempts") || optionalTableMissing(err, "caregiver_relationships")) return;
      throw err;
    }
    for (const candidate of candidates) {
      const db = await getDbConnection(env);
      let started = false;
      const eventKey = `missed-${candidate.occurrence_id}`;
      try {
        const [inserted] = await query<Json>(db,
          `INSERT IGNORE INTO caregiver_alert_attempts (event_key,event_type,relationship_id,subscription_id,occurrence_id,outcome,attempt_count,lease_expires_at)
           VALUES (?,'MISSED_DOSE',?,?,?,'CLAIMED',1,DATE_ADD(NOW(3),INTERVAL 2 MINUTE))`, [eventKey, candidate.relationship_id, candidate.subscription_id, candidate.occurrence_id]);
        let claimed = Number(inserted.affectedRows) === 1;
        if (!claimed) {
          const [retry] = await query<Json>(db,
            `UPDATE caregiver_alert_attempts SET outcome='CLAIMED',attempt_count=attempt_count+1,next_attempt_at=NULL,dispatch_started_at=NULL,lease_expires_at=DATE_ADD(NOW(3),INTERVAL 2 MINUTE)
             WHERE event_key=? AND relationship_id=? AND subscription_id=? AND outcome='RETRY' AND next_attempt_at<=NOW(3) AND attempt_count<3`,
            [eventKey, candidate.relationship_id, candidate.subscription_id]);
          claimed = Number(retry.affectedRows) === 1;
        }
        if (!claimed) continue;
        let pushConfig: ReturnType<typeof vapidConfig>;
        try { pushConfig = vapidConfig(env); }
        catch {
          await query(db, `UPDATE caregiver_alert_attempts SET outcome='RETRY',next_attempt_at=DATE_ADD(NOW(3),INTERVAL 5 MINUTE),
            error_category='push-config' WHERE event_key=? AND relationship_id=? AND subscription_id=?`,
            [eventKey, candidate.relationship_id, candidate.subscription_id]);
          continue;
        }
        await db.beginTransaction();
        const [valid] = await query<Json[]>(db,
          `SELECT o.id FROM dose_occurrences o JOIN medications m ON m.id=o.medication_id
           JOIN caregiver_relationships r ON r.patient_id=o.user_id AND r.id=? AND r.caregiver_user_id=?
             AND r.status='ACTIVE' AND r.receive_missed_dose_alerts=1
           JOIN push_subscriptions ps ON ps.id=? AND ps.user_id=r.caregiver_user_id AND ps.active=1
           WHERE o.id=? AND o.user_id=? AND o.state='MISSED' AND o.scheduled_at_utc<=?
             AND m.active=1 AND o.schedule_version=m.schedule_version AND o.local_date BETWEEN m.start_date AND m.end_date AND (o.snooze_until IS NULL OR o.snooze_until<=NOW(3))
             AND NOT EXISTS (SELECT 1 FROM activities activation WHERE activation.user_id=m.user_id AND activation.related_entity_type='MEDICATION' AND activation.related_entity_id=m.id AND activation.type IN ('MEDICINE_ADDED','MEDICINE_RESCHEDULED') AND activation.created_at>o.scheduled_at_utc)
           AND EXISTS (SELECT 1 FROM medication_times mt WHERE mt.medication_id=m.id AND TIME_FORMAT(mt.time_of_day,'%H:%i')=TIME_FORMAT(o.local_time,'%H:%i'))
           FOR UPDATE`, [candidate.relationship_id, candidate.caregiver_user_id, candidate.subscription_id, candidate.occurrence_id, candidate.user_id, cutoff]);
        if (!valid.length) {
          await query(db, "UPDATE caregiver_alert_attempts SET outcome='FAILED',error_category='eligibility-changed' WHERE event_key=? AND relationship_id=? AND subscription_id=?", [eventKey, candidate.relationship_id, candidate.subscription_id]);
          await db.commit();
          continue;
        }
        await query(db, "UPDATE caregiver_alert_attempts SET dispatch_started_at=NOW(3),lease_expires_at=DATE_ADD(NOW(3),INTERVAL 2 MINUTE) WHERE event_key=? AND relationship_id=? AND subscription_id=?", [eventKey, candidate.relationship_id, candidate.subscription_id]);
        await db.commit();
        started = true;
        const result = await (env.TEST_PUSH_SENDER ?? sendWebPush)(JSON.parse(candidate.subscription_data) as PushSubscriptionData,
          buildCaregiverMissedDosePayload(Number(candidate.occurrence_id), candidate.language_code), pushConfig);
        if (result.expired) await query(db, "UPDATE push_subscriptions SET active=0 WHERE id=?", [candidate.subscription_id]);
        await query(db,
          `UPDATE caregiver_alert_attempts SET outcome=?,provider_status=?,error_category=?,
           next_attempt_at=IF(?='RETRY',DATE_ADD(NOW(3),INTERVAL 5 MINUTE),NULL)
           WHERE event_key=? AND relationship_id=? AND subscription_id=?`,
          [result.ok ? "SENT" : result.expired ? "EXPIRED" : result.retryable ? "RETRY" : "FAILED",
            result.status ?? null, result.ok ? null : "provider", result.retryable ? "RETRY" : "", eventKey, candidate.relationship_id, candidate.subscription_id]);
      } catch {
        try { await db.rollback(); } catch {}
        try {
          await query(db, "UPDATE caregiver_alert_attempts SET outcome=?,error_category='dispatch-result-unknown' WHERE event_key=? AND relationship_id=? AND subscription_id=?",
            [started ? "UNCERTAIN" : "FAILED", eventKey, candidate.relationship_id, candidate.subscription_id]);
        } catch {}
      } finally { await db.end(); }
    }
  },

  async recoverUndispatchedMissedDoses(env: Env): Promise<void> {
    let rows: any[];
    try {
      [rows] = await query<any[]>(env,
        `SELECT o.id AS occurrence_id,o.medication_id,o.user_id,o.schedule_version,
                DATE_FORMAT(o.local_date,'%Y-%m-%d') AS local_date,TIME_FORMAT(o.local_time,'%H:%i') AS time_str,
                o.scheduled_at_utc,m.name AS medication_name,m.dosage,'MISSED' AS event_type
         FROM missed_notifications n JOIN dose_occurrences o ON o.id=n.occurrence_id
         JOIN medications m ON m.id=o.medication_id
         WHERE o.state='MISSED' AND m.active=1 AND o.schedule_version=m.schedule_version
           AND o.local_date BETWEEN m.start_date AND m.end_date
           AND (n.push_outcome='PENDING' OR
                (n.push_outcome='RETRY' AND n.push_next_attempt_at<=UTC_TIMESTAMP(3)) OR
                (n.push_outcome='CLAIMED' AND n.push_lease_expires_at<=UTC_TIMESTAMP(3)))
           AND EXISTS (SELECT 1 FROM medication_times mt WHERE mt.medication_id=m.id AND TIME_FORMAT(mt.time_of_day,'%H:%i')=TIME_FORMAT(o.local_time,'%H:%i'))`);
    } catch (error) {
      if (optionalTableMissing(error, "missed_notifications")) return;
      throw error;
    }
    for (const dose of rows) {
      const db = await getDbConnection(env);
      try { await this.sendDoseNotification(env, db, dose); }
      catch (error) {
        console.error(`[DoseBuddy Cron] Failed recovering missed notification for occurrence ${dose.occurrence_id}:`, error instanceof Error ? error.message : "unknown");
      } finally { await db.end(); }
    }
  },

  async recoverExpiredClaims(env: Env): Promise<void> {
    const [attempts] = await query<any[]>(env,
      `SELECT a.event_id,a.subscription_id,a.claim_token,a.claim_version,a.dispatch_started_at,
              o.id AS occurrence_id,o.medication_id,o.user_id,o.schedule_version,
              DATE_FORMAT(o.local_date,'%Y-%m-%d') AS local_date,TIME_FORMAT(o.local_time,'%H:%i') AS time_str,a.event_type
       FROM push_delivery_attempts a JOIN dose_occurrences o ON o.id=a.occurrence_id
       WHERE a.outcome='CLAIMED' AND a.lease_expires_at<=NOW(3)`);
    for (const attempt of attempts) {
      const db = await getDbConnection(env);
      const claim: DeliveryClaim = { eventId: String(attempt.event_id), subscriptionId: Number(attempt.subscription_id), token: String(attempt.claim_token), version: Number(attempt.claim_version) };
      try {
        if (attempt.dispatch_started_at) {
          await finalizeDelivery(db, claim, "RETRY", undefined, "lease-expired-after-dispatch");
          continue;
        }
        const occurrence: DeliveryOccurrence = {
          occurrenceId: Number(attempt.occurrence_id), medicationId: Number(attempt.medication_id), userId: Number(attempt.user_id),
          scheduleVersion: Number(attempt.schedule_version), localDate: String(attempt.local_date), localTime: String(attempt.time_str).slice(0, 5),
          eventType: String(attempt.event_type) === "MISSED" ? "MISSED" : "REMINDER"
        };
        await db.beginTransaction();
        if (await occurrenceIsCurrent(db, occurrence, true)) await releaseUnstartedClaim(db, claim, "lease-expired-before-dispatch");
        else await obsoleteClaim(db, claim);
        await db.commit();
      } catch (error) {
        try { await db.rollback(); } catch {}
        console.error(`[Web Push] Failed recovering delivery claim ${attempt.event_id}`);
      } finally {
        await db.end();
      }
    }
  },

  async sendDoseNotification(env: Env, db: any, dose: any, onlySubscriptionId?: number, queuedClaim?: DeliveryClaim): Promise<void> {
    const event: DeliveryOccurrence = {
      occurrenceId: Number(dose.occurrence_id), medicationId: Number(dose.medication_id), userId: Number(dose.user_id),
      scheduleVersion: Number(dose.schedule_version), localDate: String(dose.local_date), localTime: String(dose.time_str).slice(0, 5),
      eventType: String(dose.event_type).toUpperCase() === "MISSED" ? "MISSED" : "REMINDER",
      snoozeUntil: safeIsoDateTime(dose.snooze_until),
      scheduledAtUtc: dose.scheduled_at_utc
    };
    const eventId = notificationEventId(event);
    if (event.eventType === "MISSED") {
      try {
        const [history] = await query<any[]>(db,
          "SELECT push_outcome FROM missed_notifications WHERE event_id=? LIMIT 1", [eventId]);
        // Rows copied from pre-notification history are intentionally never
        // delivered to devices registered after the historical event.
        if (String(history[0]?.push_outcome || "") === "HISTORICAL") return;
      }
      catch (error) {
        if (optionalTableMissing(error, "missed_notifications")) return;
        throw error;
      }
    }
    if (event.eventType === "MISSED" && missedTtlSeconds(event) <= 0) {
      if (queuedClaim) await finalizeDelivery(db, queuedClaim, "OBSOLETE");
      await query(db, "UPDATE push_delivery_attempts SET outcome='OBSOLETE',next_attempt_at=NULL WHERE event_id=? AND outcome='RETRY'", [eventId]);
      try {
        await query(db, "UPDATE missed_notifications SET push_outcome='HISTORICAL',push_next_attempt_at=NULL WHERE event_id=? AND push_outcome IN ('PENDING','RETRY')", [eventId]);
      } catch (error) { if (!optionalTableMissing(error, "missed_notifications")) throw error; }
      return;
    }
    const [subscriptions] = await query<any[]>(db,
      `SELECT ps.*,u.language_code FROM push_subscriptions ps JOIN users u ON u.id=ps.user_id
       WHERE ps.user_id=? AND ps.active=1${onlySubscriptionId ? " AND ps.id=?" : ""} ORDER BY ps.id`,
      onlySubscriptionId ? [event.userId, onlySubscriptionId] : [event.userId]);
    if (!subscriptions.length) {
      if (event.eventType === "MISSED") {
        try { await summarizeMissedPush(db, eventId); }
        catch (error) { if (!optionalTableMissing(error, "missed_notifications")) throw error; }
      }
      console.info("[Web Push] Delivery summary", { eventType: event.eventType, activeSubscriptions: 0, attempts: 0, sent: 0, retry: 0, failed: 0 });
      return;
    }
    let attempted = 0;
    let accepted = 0;
    let retryable = 0;
    let failed = 0;
    const providerStatuses: number[] = [];
    for (const sub of subscriptions) {
      // A reminder is useful only within its existing dose-action window. Cap
      // the provider TTL to the remaining time so sleeping devices cannot show
      // a stale reminder after DoseBuddy has already moved the dose to MISSED.
      const providerTtl = event.eventType === "REMINDER"
        ? reminderTtlSeconds(event)
        : missedTtlSeconds(event);
      const claim = queuedClaim ?? await claimDeliveryAttempt(db, event, Number(sub.id), dose.scheduled_at_utc);
      if (!claim) continue;
      if (queuedClaim && (claim.eventId !== eventId || claim.subscriptionId !== Number(sub.id))) {
        await obsoleteClaim(db, claim);
        continue;
      }
      if (providerTtl <= 0) {
        await finalizeDelivery(db, claim, "OBSOLETE");
        continue;
      }
      if (env.REMINDER_DISPATCH_QUEUE && !env.TEST_PUSH_SENDER && !queuedClaim) {
        try {
          await env.REMINDER_DISPATCH_QUEUE.send({
            kind: "dose", occurrenceId: event.occurrenceId,
            subscriptionId: Number(sub.id), claim
          });
        } catch {
          await releaseUnstartedClaim(db, claim, "queue-unavailable");
          console.error("[Web Push] Could not queue device delivery", { eventType: event.eventType });
        }
        continue;
      }
      attempted++;
      let dispatchStarted = false;
      try {
        // Validate local configuration before crossing the uncertain-delivery
        // boundary. Missing/malformed VAPID credentials mean no provider
        // request could have been sent, so this claim is safe to retry.
        const pushConfig = vapidConfig(env);
        // Persist a recovery boundary before the provider request. If its result
        // is ambiguous, the same event ID is retried and deduplicated on device.
        await db.beginTransaction();
        if (!await occurrenceIsCurrent(db, event, true)) {
          await obsoleteClaim(db, claim);
          await db.commit();
          continue;
        }
        dispatchStarted = await startDeliveryDispatch(db, claim);
        await db.commit();
        if (!dispatchStarted) {
          continue;
        }

        // The state and dispatch lease were checked while locked above. The
        // provider request runs after that transaction has committed so slow
        // push services cannot hold dose rows and block user actions.
        const payload = buildDoseNotificationPayload(event, {
          medicationName: String(dose.medication_name),
          dosage: String(dose.dosage)
        }, sub.language_code);
        // Never hold a TiDB transaction open while waiting for a push provider.
        // The durable dispatch boundary and lease are committed above; after
        // that point the outcome is finalized in a short separate transaction.
        const sender = env.TEST_PUSH_SENDER ?? sendWebPush;
        const result = env.TEST_PUSH_SENDER
          ? await sender(JSON.parse(sub.subscription_data) as PushSubscriptionData, payload, pushConfig,
              undefined, { ttl: providerTtl, urgency: "high" })
          : await sender(JSON.parse(sub.subscription_data) as PushSubscriptionData, payload, pushConfig,
              (input, init) => fetch(input, { ...init, signal: AbortSignal.timeout(5000) }),
              { ttl: providerTtl, urgency: "high" });
        if (typeof result.status === "number") providerStatuses.push(result.status);
        await db.beginTransaction();
        if (result.expired) {
          await query(db, "UPDATE push_subscriptions SET active=0 WHERE id=?", [sub.id]);
          await finalizeDelivery(db, claim, "EXPIRED", result.status);
          failed++;
        } else if (result.ok) {
          await finalizeDelivery(db, claim, "SENT", result.status);
          accepted++;
        } else if (result.retryable) {
          await finalizeDelivery(db, claim, "RETRY", result.status, "provider");
          retryable++;
        } else {
          await finalizeDelivery(db, claim, "FAILED", result.status, "provider");
          failed++;
        }
        await db.commit();
      } catch (error) {
        try { await db.rollback(); } catch {}
        // Retry an ambiguous provider result with the same stable event ID;
        // the service worker receipt and notification tag deduplicate display.
        try {
          if (dispatchStarted) await finalizeDelivery(db, claim, "RETRY", undefined, "dispatch-uncertain");
          else await releaseUnstartedClaim(db, claim, "pre-dispatch");
          if (dispatchStarted) failed++; else retryable++;
        } catch {}
        console.error("[Web Push] Device delivery failed", {
          eventType: event.eventType,
          providerStatus: undefined,
          phase: dispatchStarted ? "dispatch" : "pre_dispatch"
        });
      }
    }
    if (event.eventType === "MISSED") {
      try { await summarizeMissedPush(db, eventId); }
      catch (error) {
        if (!optionalTableMissing(error, "missed_notifications")) {
          const dbError = error as { code?: unknown; errno?: unknown };
          console.error("[Web Push] Missed history summary update failed", { code: dbError?.code, errno: dbError?.errno });
          throw error;
        }
      }
    }
    console.info("[Web Push] Delivery summary", {
      eventType: event.eventType, activeSubscriptions: subscriptions.length,
      attempts: attempted, sent: accepted, retry: retryable, failed,
      providerStatuses
    });
  }
};

const DEFAULT_FRONTEND_ORIGIN = "https://dosebuddy-frontend.dosebuddy-health.workers.dev";
function permittedOrigin(origin: string | null, env: Env) {
  if (!origin) return null;
  const configured = env.ALLOWED_CORS_ORIGINS?.trim();
  const allowed = configured ? configured.split(",").map(value => value.trim()) : [DEFAULT_FRONTEND_ORIGIN];
  return allowed.some(value => {
    try {
      const url = new URL(value);
      return url.origin === value && url.origin === origin && ["http:", "https:"].includes(url.protocol);
    } catch { return false; }
  }) ? origin : null;
}

const fetchWithoutOriginFilter = worker.fetch;
worker.fetch = async function(request: Request, env: Env): Promise<Response> {
  const response = await fetchWithoutOriginFilter.call(worker, request, env);
  const headers = new Headers(response.headers);
  headers.delete("access-control-allow-origin");
  headers.delete("access-control-allow-credentials");
  headers.set("vary", "Origin");
  const origin = permittedOrigin(request.headers.get("origin"), env);
  if (origin) headers.set("access-control-allow-origin", origin);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
};

export default worker;
