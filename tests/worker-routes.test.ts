import test from "node:test";
import assert from "node:assert/strict";
import worker from "../cloudflare-worker/index.ts";
import { webPushFixture } from "./web-push-fixture.ts";

const patient = { id: 1, email: "patient@example.test", password_hash: "password123", name: "Patient", role: "PATIENT", time_zone: "UTC", accepted_terms: 1 };
const caregiver = { id: 2, email: "caregiver@example.test", password_hash: "password123", name: "Caregiver", role: "CAREGIVER", patient_email: patient.email, time_zone: "UTC", accepted_terms: 1 };
const utcDateOffset = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);
const dateOffsetInZone = (days: number, timeZone: string) => {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date());
  const today = `${parts.find(x => x.type === "year")?.value}-${parts.find(x => x.type === "month")?.value}-${parts.find(x => x.type === "day")?.value}`;
  const date = new Date(`${today}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
};

class RouteDbAdapter {
  calls: Array<[string, unknown[]]> = [];
  actor: any = patient;
  medication = { id: 7, user_id: 1, name: "Current med", dosage: "5mg", instructions: null, start_date: "2026-01-01", end_date: "2026-12-31", active: 1, schedule_version: 3 };
  failMedicationInsert?: Error;
  failTimeZoneUpdate?: Error;
  missingLanguageColumn = false;
  failIntakeLogInsert?: Error;
  medicationInsertFailures = 0;
  commits = 0;
  rollbacks = 0;
  activePushSubscriptions: any[] = [];
  quickSymptomRows: any[] = [];
  quickSymptomInsertValues: unknown[] | null = null;
  quickMedicationOwners: any[] = [{ id: 7, user_id: 1 }, { id: 8, user_id: 2 }];
  missingPushSubscriptionTable = false;
  reportMedications: any[] = [{ id: 7, name: "Current med", dosage: "5mg", instructions: "After food", start_date: "2020-01-01", end_date: null, scheduled_times: "08:00,20:00" }];
  reportTodayRows: any[] = [{ id: 7, name: "Current med", dosage: "5mg", instructions: "After food", scheduled_time: "08:00" }, { id: 7, name: "Current med", dosage: "5mg", instructions: "After food", scheduled_time: "20:00" }];
  reportTodayLogs: any[] = [];
  adherenceCounts = { total: 2, taken: 1, missed: 1, skipped: 0 };
  missedWindows = { missedToday: 0, missedThisWeek: 2, missedThisMonth: 5 };
  pendingCount = 1;
  reportTodayOccurrences: any[] = [];
  reportSymptoms: any[] = [];
  reportWaterEntries: any[] = [];
  reportWaterGoal: number | null = null;
  reportWaterClinicianLimit = false;
  reportDoseRows: any[] = [{ id: 4, date: utcDateOffset(-3), time: "09:00", medicationId: 7, medicineName: "Current med", dosage: "5mg", status: "TAKEN" }];
  reportArchiveRows: any[] = [];
  reportVitals: any[] = [{ recorded_at: `${utcDateOffset(-3)} 05:00:00`, bp_systolic: 118, bp_diastolic: 76, blood_sugar: null, weight: 64.5, heart_rate: 72, temperature: 36.8, notes: "Recorded at home" }];
  reportBmi: any[] = [{ created_at: `${utcDateOffset(-3)} 05:00:00`, bmi_value: 22.4, bmi_category: "NORMAL", height: 170, weight: 64.5 }];

  async query(statement: string, values: unknown[] = []): Promise<any> {
    this.calls.push([statement, values]);
    if (statement.startsWith("INSERT INTO medications") && this.failMedicationInsert && this.medicationInsertFailures++ === 0) throw this.failMedicationInsert;
    if (statement.startsWith("UPDATE users SET time_zone") && this.failTimeZoneUpdate) throw this.failTimeZoneUpdate;
    if (statement.startsWith("UPDATE users SET language_code=")) {
      if (this.missingLanguageColumn) throw Object.assign(new Error("Unknown column 'language_code'"), { code: "ER_BAD_FIELD_ERROR" });
      this.actor.language_code = values[0];
      return [{ affectedRows: 1 }, undefined];
    }
    if (statement.startsWith("INSERT INTO intake_logs") && this.failIntakeLogInsert) throw this.failIntakeLogInsert;
    if (statement.includes("FROM users WHERE email=?")) {
      const user = String(values[0]) === caregiver.email ? caregiver : this.actor;
      return [[user], undefined];
    }
    if (statement.includes("FROM users WHERE id=?")) {
      return [[Number(values[0]) === caregiver.id ? caregiver : this.actor], undefined];
    }
    if (statement.includes("FROM symptom_entries se")) {
      if (statement.includes("se.id=?")) {
        // Detail route: filter by id (values[0]) and user_id (values[1])
        return [this.quickSymptomRows.filter(r => Number(r.id) === Number(values[0]) && Number(values[1]) === patient.id), undefined];
      }
      return [this.quickSymptomRows, undefined];
    }
    if (statement.startsWith("SELECT id FROM symptom_entries WHERE id=? AND user_id=?")) {
      return [this.quickSymptomRows.filter(r => Number(r.id) === Number(values[0]) && Number(values[1]) === patient.id), undefined];
    }
    if (statement.startsWith("UPDATE symptom_entries SET")) {
      const row = this.quickSymptomRows.find(r => Number(r.id) === Number(values[6]) && Number(values[7]) === patient.id);
      if (row) Object.assign(row, { medicationId: values[0], symptom: values[1], severity: values[2], notes: values[5] });
      return [{ affectedRows: row ? 1 : 0 }, undefined];
    }
    if (statement.startsWith("DELETE FROM symptom_entries")) {
      const before = this.quickSymptomRows.length;
      this.quickSymptomRows = this.quickSymptomRows.filter(r => !(Number(r.id) === Number(values[0]) && Number(values[1]) === patient.id));
      return [{ affectedRows: before - this.quickSymptomRows.length }, undefined];
    }
    if (statement.includes("SELECT id FROM medications WHERE id=? AND user_id=?")) {
      return [this.quickMedicationOwners.filter(row => Number(row.id) === Number(values[0]) && Number(row.user_id) === Number(values[1])), undefined];
    }
    if (statement.includes("SELECT id FROM medications WHERE user_id=? FOR UPDATE")) return [[{ id: this.medication.id }], undefined];
    if (statement.startsWith("INSERT INTO streak_dose_history")) return [{ affectedRows: 0 }, undefined];
    if (statement.startsWith("INSERT INTO symptom_entries")) {
      this.quickSymptomInsertValues = [...values];
      return [{ insertId: 33, affectedRows: 1 }, undefined];
    }
    if (statement.includes("SELECT id,endpoint,subscription_data FROM push_subscriptions") && this.missingPushSubscriptionTable) {
      throw Object.assign(new Error("Table 'dosebuddy_test.push_subscriptions' doesn't exist"), { code: "ER_NO_SUCH_TABLE", errno: 1146 });
    }
    if (statement.includes("SELECT id,endpoint,subscription_data FROM push_subscriptions")) return [this.activePushSubscriptions, undefined];
    if (statement.includes("COUNT(DISTINCT event_id)")) return [[{ c: 0 }], undefined];
    if (statement.includes("SELECT * FROM medications WHERE id=? FOR UPDATE")) return [[this.medication], undefined];
    if (statement.includes("SELECT m.* FROM medications m JOIN medication_times")) return [[this.medication], undefined];
    if (statement.includes("JSON_ARRAYAGG") && statement.includes("FROM medications")) {
      return [[{ ...this.medication, times: [{ id: 1, timeOfDay: "08:00:00" }] }], undefined];
    }
    if (statement.includes("FROM medications m LEFT JOIN medication_times")) return [this.reportMedications, undefined];
    if (statement.includes("SELECT MIN(") && statement.includes("AS first_record")) return [[{ first_record: "2020-01-01" }], undefined];
    if (statement.includes("FROM medications m JOIN medication_times") && statement.includes("AS scheduled_time")) return [this.reportTodayRows, undefined];
    if (statement.includes("FROM intake_logs WHERE marker_user_id=? AND date=?") && statement.includes("AS scheduled_time")) return [this.reportTodayLogs, undefined];
    if (statement.includes("FROM dose_occurrences WHERE user_id=? AND local_date=?") && statement.includes("AS scheduled_time")) return [this.reportTodayOccurrences, undefined];
    if (statement.includes("FROM intake_logs l LEFT JOIN medications")) return [this.reportDoseRows, undefined];
    if (statement.includes("COUNT(*) AS total") && statement.includes("FROM intake_logs WHERE marker_user_id=?")) return [[this.adherenceCounts], undefined];
    if (statement.includes("SUM(date=? AND status='MISSED') AS missedToday")) return [[this.missedWindows], undefined];
    if (statement.includes("COUNT(*) AS pending FROM medications m JOIN medication_times mt")) return [[{ pending: this.pendingCount }], undefined];
    if (statement.includes("FROM streak_dose_history h LEFT JOIN dose_occurrences")) return [this.reportArchiveRows, undefined];
    if (statement.includes("FROM streak_legacy_evidence h LEFT JOIN intake_logs")) return [[], undefined];
    if (statement.includes("FROM symptom_entries WHERE user_id=? AND onset_at")) return [this.reportSymptoms, undefined];
    if (statement.includes("FROM water_intake_preferences WHERE user_id=?")) return [this.reportWaterGoal == null ? [] : [{ daily_goal_ml: this.reportWaterGoal, clinician_limit: this.reportWaterClinicianLimit ? 1 : 0 }], undefined];
    if (statement.includes("FROM water_intake_entries WHERE user_id=? AND local_date BETWEEN")) return [this.reportWaterEntries, undefined];
    if (statement.includes("FROM vital_records WHERE user_id=? AND recorded_at")) return [this.reportVitals, undefined];
    if (statement.includes("FROM bmi_records WHERE user_id=? AND created_at")) return [this.reportBmi, undefined];
    if (statement.includes("FROM intake_logs l JOIN medications m")) {
      return [[{ id: 4, date: "2026-10-13", time: "09:00", medicationId: 7, medicineName: this.medication.name, dosage: this.medication.dosage, status: "MISSED" }], undefined];
    }
    if (statement.includes("FROM intake_logs WHERE marker_user_id=?") && statement.includes("FOR UPDATE")) return [[], undefined];
    if (statement.startsWith("INSERT INTO medications")) return [{ insertId: 8, affectedRows: 1 }, undefined];
    if (statement.startsWith("INSERT INTO dose_occurrences")) return [{ insertId: 9, affectedRows: 1 }, undefined];
    if (statement.startsWith("UPDATE dose_occurrences")) return [{ affectedRows: 1 }, undefined];
    if (statement.startsWith("INSERT INTO intake_logs")) return [{ insertId: 11, affectedRows: 1 }, undefined];
    return [{ affectedRows: 1, insertId: 12 }, undefined];
  }
  async beginTransaction() {}
  async commit() { this.commits++; }
  async rollback() { this.rollbacks++; }
  async end() {}
}

function env(db: RouteDbAdapter, additions: Record<string, unknown> = {}): any {
  return { ...additions, JWT_SECRET: "route-test-secret", TEST_DB_FACTORY: async () => db };
}

async function login(db: RouteDbAdapter, email = patient.email) {
  const response = await worker.fetch(new Request("https://dosebuddy.test/api/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, password: "password123" })
  }), env(db));
  assert.equal(response.status, 200);
  return response.json() as Promise<any>;
}

function authorized(path: string, token: string, method = "GET", body?: unknown, extraHeaders: Record<string, string> = {}) {
  return new Request(`https://dosebuddy.test${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...extraHeaders, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
}

test("auth routes execute their existing response contracts", async () => {
  const db = new RouteDbAdapter();
  const invalidSignup = await worker.fetch(new Request("https://dosebuddy.test/api/auth/signup", { method: "POST", body: "{}" }), env(db));
  assert.equal(invalidSignup.status, 400);

  const session = await login(db);
  assert.equal(session.id, patient.id);
  assert.equal(session.timeZone, "UTC");
  assert.ok(session.accessToken);
  assert.ok(session.refreshToken);

  const refresh = await worker.fetch(new Request("https://dosebuddy.test/api/auth/refresh", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ refreshToken: session.refreshToken })
  }), env(db));
  assert.equal(refresh.status, 200);
  assert.ok((await refresh.json() as any).accessToken);
});

test("language preference validates the registry and follows the account across sessions", async () => {
  const db = new RouteDbAdapter();
  db.actor = { ...patient };
  const first = await login(db);
  assert.equal(first.language, 'en');
  assert.equal(first.languageSyncAvailable, false);
  const invalid = await worker.fetch(authorized('/api/user/language', first.accessToken, 'PUT', { language: 'zz' }), env(db));
  assert.equal(invalid.status, 400);
  assert.equal(db.actor.language_code, undefined);
  const saved = await worker.fetch(authorized('/api/user/language', first.accessToken, 'PUT', { language: 'ta' }), env(db));
  assert.equal(saved.status, 200);
  assert.equal((await saved.json() as any).language, 'ta');
  const second = await login(db);
  assert.equal(second.language, 'ta');
  assert.equal(second.languageSyncAvailable, true);
  const profile = await worker.fetch(authorized('/api/user/profile/1', second.accessToken), env(db));
  assert.equal((await profile.json() as any).language, 'ta');
  assert.equal(db.calls.filter(([statement]) => statement.startsWith('UPDATE users SET language_code=')).length, 1);
});

test("language selection reports an unapplied migration without changing the account", async () => {
  const db = new RouteDbAdapter();
  db.actor = { ...patient };
  db.missingLanguageColumn = true;
  const session = await login(db);
  const response = await worker.fetch(authorized('/api/user/language', session.accessToken, 'PUT', { language: 'ur' }), env(db));
  assert.equal(response.status, 503);
  assert.equal(db.actor.language_code, undefined);
  const problem = await response.json() as any;
  assert.equal(problem.code, 'LANGUAGE_MIGRATION_REQUIRED');
  assert.match(problem.message, /migration/);
});

test("refresh keeps a fixed 30-day login window", async () => {
  const db = new RouteDbAdapter();
  const session = await login(db);
  const payload = (token: string) => JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8"));
  const initialRefresh = payload(session.refreshToken);
  const initialAccess = payload(session.accessToken);
  assert.equal(initialRefresh.exp - initialRefresh.sessionStartedAt, 30 * 24 * 60 * 60);
  assert.equal(initialAccess.sessionStartedAt, initialRefresh.sessionStartedAt);

  const response = await worker.fetch(new Request("https://dosebuddy.test/api/auth/refresh", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ refreshToken: session.refreshToken })
  }), env(db));
  assert.equal(response.status, 200);
  const renewed = await response.json() as any;
  assert.equal(payload(renewed.refreshToken).sessionStartedAt, initialRefresh.sessionStartedAt);
  assert.equal(payload(renewed.refreshToken).exp, initialRefresh.exp);
  assert.equal(payload(renewed.accessToken).sessionStartedAt, initialRefresh.sessionStartedAt);
});

test("medicine creation saves explicit stock and rejects fabricated or incompatible quantities", async () => {
  const db = new RouteDbAdapter();
  const { accessToken } = await login(db);
  const base = { name: "Test tablet", dosage: "1 tablet", startDate: "2026-12-01", endDate: "2026-12-30", times: ["09:00"] };
  const invalid = await worker.fetch(authorized("/api/medications/add", accessToken, "POST", {
    ...base, stock: { enabled: true, initialQuantity: 10, unit: "ML", quantityPerDose: 1 }
  }), env(db));
  assert.equal(invalid.status, 400);
  assert.equal(db.calls.some(([sql]) => sql.startsWith("INSERT INTO medicine_tracking")), false);
  const added = await worker.fetch(authorized("/api/medications/add", accessToken, "POST", {
    ...base, courseStartDate: "2026-12-01", courseEndDate: "2026-12-30",
    stock: { enabled: true, initialQuantity: 30, unit: "TABLET", quantityPerDose: 1 }
  }), env(db));
  assert.equal(added.status, 200);
  const tracking = db.calls.find(([sql]) => sql.startsWith("INSERT INTO medicine_tracking"));
  assert.ok(tracking);
  assert.equal(tracking[1][3], 30);
  assert.ok(db.calls.some(([sql]) => sql.startsWith("INSERT INTO medicine_stock_transactions")));
});

test("stock updates require patient ownership and an idempotent request key", async () => {
  class StockDb extends RouteDbAdapter {
    override async query(sql: string, values: unknown[] = []): Promise<any> {
      if (sql.startsWith("SELECT quantity,unit,cycle FROM medicine_tracking")) {
        this.calls.push([sql, values]);
        return [[{ quantity: 5, unit: "TABLET", cycle: 1 }], undefined];
      }
      return super.query(sql, values);
    }
  }
  const db = new StockDb();
  const { accessToken } = await login(db);
  const payload = { quantity: 5, unit: "TABLET", date: "2026-12-14", idempotencyKey: "refill-test-001" };
  const otherUser = await worker.fetch(authorized("/api/medications/8/refills", accessToken, "POST", payload), env(db));
  assert.equal(otherUser.status, 404);
  const missingKey = await worker.fetch(authorized("/api/medications/7/refills", accessToken, "POST", { ...payload, idempotencyKey: "" }), env(db));
  assert.equal(missingKey.status, 400);
  const saved = await worker.fetch(authorized("/api/medications/7/refills", accessToken, "POST", payload), env(db));
  assert.equal(saved.status, 200);
  assert.deepEqual(await saved.json(), { quantity: 10, duplicate: false });
  assert.ok(db.calls.some(([sql, params]) => sql.startsWith("SELECT quantity,unit,cycle FROM medicine_tracking") && params[1] === patient.id));
});

test("refill dock reads only patient-owned reminders and dismissal binds the actor", async () => {
  class ReminderDb extends RouteDbAdapter {
    override async query(sql: string, values: unknown[] = []): Promise<any> {
      if (sql.includes("FROM medicine_tracking t") && sql.includes("JOIN medications")) {
        this.calls.push([sql, values]); return [[], undefined];
      }
      return super.query(sql, values);
    }
  }
  const db = new ReminderDb();
  const { accessToken } = await login(db);
  const read = await worker.fetch(authorized("/api/refill-reminders", accessToken), env(db));
  assert.equal(read.status, 200);
  assert.deepEqual(await read.json(), { reminders: [] });
  assert.ok(db.calls.some(([sql, values]) => sql.includes("FROM medicine_tracking t") &&
    sql.includes("t.user_id=?") && sql.includes("m.user_id=?") && values[0] === patient.id && values[1] === patient.id));
  const dismiss = await worker.fetch(authorized("/api/refill-reminders/45/dismiss", accessToken, "POST"), env(db));
  assert.equal(dismiss.status, 200);
  assert.ok(db.calls.some(([sql, values]) => sql.startsWith("UPDATE medicine_refill_reminders SET dismissed_at") && values[0] === 45 && values[1] === patient.id));
  db.actor = caregiver;
  const caregiverSession = await login(db, caregiver.email);
  const denied = await worker.fetch(authorized("/api/refill-reminders", caregiverSession.accessToken), env(db));
  assert.equal(denied.status, 403);
});

test("history route returns the medicineName field used by the UI", async () => {
  const db = new RouteDbAdapter();
  const { accessToken } = await login(db);
  const response = await worker.fetch(authorized("/api/logs/history/1?page=0&size=100", accessToken), env(db));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), [{
    id: 4,
    date: "2026-10-13",
    time: "09:00",
    medicationId: 7,
    medicineName: "Current med",
    dosage: "5mg",
    status: "MISSED"
  }]);
});

test("history rejects requests that would require unbounded row reads", async () => {
  const db = new RouteDbAdapter();
  const { accessToken } = await login(db);
  for (const query of ["page=10000&size=500", "page=-1&size=100", "page=0&size=101"]) {
    const response = await worker.fetch(authorized(`/api/logs/history/1?${query}`, accessToken), env(db));
    assert.equal(response.status, 400);
  }
});

test("history filters are bound to the owning patient and reject unsupported states", async () => {
  const db = new RouteDbAdapter();
  const { accessToken } = await login(db);
  const filtered = await worker.fetch(authorized("/api/logs/history/1?page=0&size=100&from=2026-10-01&to=2026-10-31&medicine=Current&status=MISSED", accessToken), env(db));
  assert.equal(filtered.status, 200);
  const read = db.calls.find(([sql]) => sql.includes("FROM intake_logs l JOIN medications m") && sql.includes("m.name LIKE ?"));
  assert.ok(read);
  assert.deepEqual(read[1], [1, "2026-10-01", "2026-10-31", "%Current%", "MISSED"]);
  const invalid = await worker.fetch(authorized("/api/logs/history/1?status=PENDING", accessToken), env(db));
  assert.equal(invalid.status, 400);
});

test("adherence stats include the field names consumed by History and Analytics", async () => {
  const db = new RouteDbAdapter();
  const { accessToken } = await login(db);
  const response = await worker.fetch(authorized("/api/logs/adherence/stats/1?days=0", accessToken), env(db));
  assert.equal(response.status, 200);
  const stats = await response.json() as any;
  assert.equal(stats.takenDoses, 1);
  assert.equal(stats.missedDoses, 1);
  assert.equal(stats.pendingDoses, 1);
  assert.ok(db.calls.some(([sql]) => sql.includes("COUNT(*) AS pending FROM medications m JOIN medication_times mt") && sql.includes("m.active=1")),
    "open slots come from today's active schedule rather than only materialized occurrences");
  assert.equal(stats.totalDoses, 3);
  assert.equal(stats.adherencePercentage, 50);
  assert.equal(stats.missedThisMonth, 5);
  const filtered = await worker.fetch(authorized("/api/logs/adherence/stats/1?days=7", accessToken), env(db));
  assert.equal(filtered.status, 200);
  assert.equal((await filtered.json() as any).missedThisMonth, 5, "fixed windows do not shrink to the selected range");
});

test("quick symptom logging lists only the authenticated patient's three newest entries", async () => {
  const db = new RouteDbAdapter();
  db.quickSymptomRows = [{ id: 3, symptom: "Headache", severity: 4, onsetAt: "2026-12-09T15:30:00.000Z", timeZone: "Asia/Kolkata", medicationId: 7, medicationName: "Current med", notes: null }];
  const { accessToken } = await login(db);
  const response = await worker.fetch(authorized("/api/quick-symptoms", accessToken), env(db));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), db.quickSymptomRows);
  const read = db.calls.find(([sql]) => sql.includes("FROM symptom_entries se"));
  assert.ok(read);
  assert.deepEqual(read[1], [patient.id]);
  assert.match(read[0], /WHERE se\.user_id=\?/);
  assert.match(read[0], /LIMIT 3/);
  assert.match(read[0], /m\.user_id=se\.user_id/);
});

test("emergency settings and retry are patient-owned and reject unapproved recipients", async () => {
  const db = new RouteDbAdapter();
  const { accessToken } = await login(db);
  const get = await worker.fetch(authorized("/api/emergency/settings", accessToken), env(db));
  assert.equal(get.status, 200);
  assert.equal((await get.json() as any).settings.enabled, 0);
  const ownerRead = db.calls.find(([sql]) => sql.includes("FROM emergency_sharing_settings s WHERE"));
  assert.deepEqual(ownerRead?.[1], [patient.id]);
  const noConfirmation = await worker.fetch(authorized("/api/emergency/settings", accessToken, "PUT", {
    enabled: true, shareLocation: false, relationshipId: 4, consentVersion: 1
  }), env(db));
  assert.equal(noConfirmation.status, 400);
  const noLocationConfirmation = await worker.fetch(authorized("/api/emergency/settings", accessToken, "PUT", {
    enabled: false, shareLocation: true, relationshipId: 4, consentVersion: 1
  }), env(db));
  assert.equal(noLocationConfirmation.status, 400);
  const otherPatientRelationship = await worker.fetch(authorized("/api/emergency/settings", accessToken, "PUT", {
    enabled: true, shareLocation: false, relationshipId: 4, consentVersion: 1, confirmed: true
  }), env(db));
  assert.equal(otherPatientRelationship.status, 403);
  assert.ok(db.calls.some(([sql, values]) => sql.includes("FROM caregiver_relationships WHERE id=? AND patient_id=?") && values[1] === patient.id));
  const otherEvent = await worker.fetch(authorized("/api/emergency/retry", accessToken, "POST", {
    eventId: "00000000-0000-4000-8000-000000000001"
  }), env(db));
  assert.equal(otherEvent.status, 404);
  assert.ok(db.calls.some(([sql, values]) => sql.includes("FROM emergency_events WHERE id=? AND user_id=?") && values[1] === patient.id));
  db.actor = caregiver;
  const caregiverSession = await login(db, caregiver.email);
  assert.equal((await worker.fetch(authorized("/api/emergency/settings", caregiverSession.accessToken), env(db))).status, 403);
});

test("emergency event routes reject unconfirmed creation and caregiver writes", async () => {
  const db = new RouteDbAdapter();
  const { accessToken } = await login(db);
  const unconfirmed = await worker.fetch(authorized("/api/emergency/events", accessToken, "POST", {
    requestId: "b8bc8409-5c2e-474e-8215-2836a06d8c4e", shareLocation: false
  }), env(db));
  assert.equal(unconfirmed.status, 400);
  const invalid = await worker.fetch(authorized("/api/emergency/events/not-an-event", accessToken), env(db));
  assert.equal(invalid.status, 404);
  db.actor = caregiver;
  const caregiverSession = await login(db, caregiver.email);
  const caregiverWrite = await worker.fetch(authorized("/api/emergency/events", caregiverSession.accessToken, "POST", {
    requestId: "b8bc8409-5c2e-474e-8215-2836a06d8c4e", confirmed: true, shareLocation: false
  }), env(db));
  assert.equal(caregiverWrite.status, 403);
  const caregiverProfile = await worker.fetch(authorized("/api/emergency/profile", caregiverSession.accessToken), env(db));
  assert.equal(caregiverProfile.status, 403);
});

test("emergency calling region uses connection country and has a safe unknown fallback", async () => {
  const db = new RouteDbAdapter();
  const { accessToken } = await login(db);
  const india = authorized("/api/emergency/region", accessToken);
  Object.defineProperty(india, "cf", { value: { country: "IN" } });
  const detected = await worker.fetch(india, env(db));
  assert.equal(detected.status, 200);
  assert.equal((await detected.json() as any).region.emergency, "112");
  const unknown = await worker.fetch(authorized("/api/emergency/region", accessToken), env(db));
  assert.equal((await unknown.json() as any).region, null);
});

test("location preflight uses server rules and does not create an alert", async () => {
  const db = new RouteDbAdapter();
  const { accessToken } = await login(db);
  for (const [message, expected] of [
    ["I have chest pain and trouble breathing", true],
    ["I do not have chest pain", false],
    ["What are the signs of chest pain?", false]
  ] as const) {
    const response = await worker.fetch(authorized("/api/emergency/assess", accessToken, "POST", { message }), env(db));
    assert.equal(response.status, 200);
    assert.equal((await response.json() as any).possibleEmergency, expected);
  }
  assert.equal(db.calls.some(([sql]) => sql.includes("emergency_events")), false);
});

test("quick symptom creation validates input, owns medication links, and stores onset in UTC", async () => {
  const db = new RouteDbAdapter();
  db.actor = { ...patient, time_zone: "Asia/Kolkata" };
  const { accessToken } = await login(db);
  const valid = { symptom: " Headache ", severity: 5, onsetAt: "2020-12-09T15:30:00.000Z", medicationId: 7, notes: "Mild after lunch", userId: 2 };
  for (const invalid of [
    null,
    { ...valid, symptom: "  " },
    { ...valid, symptom: "x".repeat(121) },
    { ...valid, severity: 0 },
    { ...valid, severity: 11 },
    { ...valid, severity: 4.5 },
    { ...valid, onsetAt: "2026-02-30T08:00:00.000Z" },
    { ...valid, onsetAt: "2099-12-10T15:30:00.000Z" },
    { ...valid, timeZone: "Invalid/Zone" },
    { ...valid, notes: "x".repeat(501) }
  ]) {
    const response = await worker.fetch(authorized("/api/quick-symptoms", accessToken, "POST", invalid), env(db));
    assert.equal(response.status, 400, JSON.stringify(invalid));
  }
  assert.equal(db.quickSymptomInsertValues, null, "rejected input must not be persisted");

  const created = await worker.fetch(authorized("/api/quick-symptoms", accessToken, "POST", valid), env(db));
  assert.equal(created.status, 201);
  assert.deepEqual(await created.json(), {
    id: 33, symptom: "Headache", severity: 5, onsetAt: "2020-12-09T15:30:00.000Z",
    timeZone: "Asia/Kolkata", medicationId: 7, notes: "Mild after lunch"
  });
  assert.deepEqual(db.quickSymptomInsertValues, [patient.id, 7, "Headache", 5, "2020-12-09 15:30:00.000", "Asia/Kolkata", "Mild after lunch"]);
  const symptomInsert = db.calls.find(([sql]) => sql.startsWith("INSERT INTO symptom_entries"))?.[0] ?? "";
  for (const required of ["created_at", "updated_at", "possible_side_effect", "status", "UTC_TIMESTAMP(6)"]) {
    assert.ok(symptomInsert.includes(required), `symptom save must supply ${required} for the deployed no-default schema`);
  }

  db.quickSymptomInsertValues = null;
  const crossUserMedication = await worker.fetch(authorized("/api/quick-symptoms", accessToken, "POST", { ...valid, medicationId: 8 }), env(db));
  assert.equal(crossUserMedication.status, 400);
  assert.equal(db.quickSymptomInsertValues, null);

  const unassociated = await worker.fetch(authorized("/api/quick-symptoms", accessToken, "POST", { ...valid, medicationId: null }), env(db));
  assert.equal(unassociated.status, 201);
  assert.equal(db.quickSymptomInsertValues?.[1], null);
});

test("quick symptom logging is patient-only and rejects an empty JSON body", async () => {
  const db = new RouteDbAdapter();
  db.actor = caregiver;
  const session = await login(db, caregiver.email);
  const response = await worker.fetch(authorized("/api/quick-symptoms", session.accessToken), env(db));
  assert.equal(response.status, 403);
  db.actor = patient;
  const { accessToken } = await login(db);
  const empty = await worker.fetch(new Request("https://dosebuddy.test/api/quick-symptoms", {
    method: "POST", headers: { authorization: `Bearer ${accessToken}`, "content-type": "application/json" }, body: ""
  }), env(db));
  assert.equal(empty.status, 400);
});

test("symptom detail loads the correct record for the authenticated patient", async () => {
  const db = new RouteDbAdapter();
  db.quickSymptomRows = [{ id: 3, symptom: "Headache", severity: 4, onsetAt: "2026-12-09T15:30:00.000Z", timeZone: "Asia/Kolkata", medicationId: 7, medicationName: "Current med", notes: "Mild" }];
  const { accessToken } = await login(db);
  const response = await worker.fetch(authorized("/api/quick-symptoms/3", accessToken), env(db));
  assert.equal(response.status, 200);
  const record = await response.json() as any;
  assert.equal(record.id, 3);
  assert.equal(record.symptom, "Headache");
  assert.equal(record.severity, 4);
  assert.equal(record.medicationName, "Current med");
  assert.equal(record.notes, "Mild");
  const detailCall = db.calls.find(([sql]) => sql.includes("FROM symptom_entries se") && sql.includes("se.id=?"));
  assert.ok(detailCall, "detail query must use se.id=?");
  assert.deepEqual(detailCall![1], [3, patient.id]);
});

test("symptom detail rejects an unauthenticated request", async () => {
  const db = new RouteDbAdapter();
  const response = await worker.fetch(new Request("https://dosebuddy.test/api/quick-symptoms/3"), env(db));
  assert.equal(response.status, 401);
});

test("symptom detail rejects access from a caregiver account", async () => {
  const db = new RouteDbAdapter();
  db.actor = caregiver;
  const session = await login(db, caregiver.email);
  const response = await worker.fetch(authorized("/api/quick-symptoms/3", session.accessToken), env(db));
  assert.equal(response.status, 403);
});

test("symptom detail returns 404 when record belongs to another user or does not exist", async () => {
  const db = new RouteDbAdapter();
  db.quickSymptomRows = []; // simulate no row found (other user's or deleted record)
  const { accessToken } = await login(db);
  const response = await worker.fetch(authorized("/api/quick-symptoms/99", accessToken), env(db));
  assert.equal(response.status, 404);
  assert.equal((await response.json() as any).message, "Symptom record not found");
});

test("symptom detail rejects a missing or non-numeric symptom ID", async () => {
  const db = new RouteDbAdapter();
  const { accessToken } = await login(db);
  const nanResponse = await worker.fetch(authorized("/api/quick-symptoms/abc", accessToken), env(db));
  assert.equal(nanResponse.status, 400, "non-numeric ID is invalid input");
  const zeroResponse = await worker.fetch(authorized("/api/quick-symptoms/0", accessToken), env(db));
  assert.equal(zeroResponse.status, 400, "zero ID rejected with 400");
});

test("symptom edit and delete enforce patient ownership, validation, and medication ownership", async () => {
  const db = new RouteDbAdapter();
  db.quickSymptomRows = [{ id: 3, symptom: "Headache", severity: 4, medicationId: null, notes: null }];
  const { accessToken } = await login(db);
  const update = { symptom: "Body ache", severity: 6, onsetAt: "2020-12-09T15:30:00.000Z", timeZone: "UTC", medicationId: 7, notes: "Better now" };
  assert.equal((await worker.fetch(authorized("/api/quick-symptoms/3", accessToken, "PUT", { ...update, severity: 12 }), env(db))).status, 400);
  assert.equal((await worker.fetch(authorized("/api/quick-symptoms/3", accessToken, "PUT", { ...update, medicationId: 8 }), env(db))).status, 400);
  const changed = await worker.fetch(authorized("/api/quick-symptoms/3", accessToken, "PUT", update), env(db));
  assert.equal(changed.status, 200);
  assert.equal((await changed.json() as any).symptom, "Body ache");
  assert.equal(db.quickSymptomRows[0].symptom, "Body ache");
  assert.deepEqual(db.calls.find(([sql]) => sql.startsWith("UPDATE symptom_entries SET"))?.[1]?.slice(-2), [3, patient.id]);
  assert.equal((await worker.fetch(authorized("/api/quick-symptoms/99", accessToken, "PUT", update), env(db))).status, 404);
  assert.equal((await worker.fetch(authorized("/api/quick-symptoms/99", accessToken, "DELETE"), env(db))).status, 404);
  assert.equal((await worker.fetch(authorized("/api/quick-symptoms/abc", accessToken, "PUT", update), env(db))).status, 400);
  assert.equal((await worker.fetch(authorized("/api/quick-symptoms/0", accessToken, "DELETE"), env(db))).status, 400);
  assert.equal((await worker.fetch(authorized("/api/quick-symptoms/3", accessToken, "DELETE"), env(db))).status, 200);
  assert.equal(db.quickSymptomRows.length, 0);
  assert.equal((await worker.fetch(authorized("/api/quick-symptoms/3", accessToken), env(db))).status, 404);
  db.actor = caregiver;
  const caregiverSession = await login(db, caregiver.email);
  assert.equal((await worker.fetch(authorized("/api/quick-symptoms/3", caregiverSession.accessToken, "PUT", update), env(db))).status, 403);
  assert.equal((await worker.fetch(authorized("/api/quick-symptoms/3", caregiverSession.accessToken, "DELETE"), env(db))).status, 403);
});

test("recent symptoms list still loads after adding detail route", async () => {
  const db = new RouteDbAdapter();
  db.quickSymptomRows = [
    { id: 1, symptom: "Nausea", severity: 3, onsetAt: "2026-12-08T10:00:00.000Z", timeZone: "UTC", medicationId: null, medicationName: null, notes: null },
    { id: 2, symptom: "Fatigue", severity: 5, onsetAt: "2026-12-07T08:00:00.000Z", timeZone: "UTC", medicationId: null, medicationName: null, notes: null }
  ];
  const { accessToken } = await login(db);
  const response = await worker.fetch(authorized("/api/quick-symptoms", accessToken), env(db));
  assert.equal(response.status, 200);
  const list = await response.json() as any[];
  assert.equal(list.length, 2);
  assert.equal(list[0].symptom, "Nausea");
});

test("symptom creation still works after adding detail route", async () => {
  const db = new RouteDbAdapter();
  db.actor = { ...patient, time_zone: "UTC" };
  const { accessToken } = await login(db);
  const response = await worker.fetch(authorized("/api/quick-symptoms", accessToken, "POST", {
    symptom: "Cough", severity: 3, onsetAt: "2026-12-09T10:00:00.000Z", timeZone: "UTC", medicationId: null, notes: null
  }), env(db));
  assert.equal(response.status, 201);
  const created = await response.json() as any;
  assert.equal(created.symptom, "Cough");
  assert.equal(created.id, 33);
});

test("health report matches the frontend DTO, date-bounds records, and uses authenticated ownership", async () => {
  const db = new RouteDbAdapter();
  // Generate its range in the same saved timezone the Worker uses; UTC and
  // India can differ by a calendar date near midnight.
  db.actor = { ...patient, time_zone: "Asia/Kolkata" };
  const to = dateOffsetInZone(0, "Asia/Kolkata");
  const from = dateOffsetInZone(-6, "Asia/Kolkata");
  db.reportDoseRows = [
    { id: 4, date: utcDateOffset(-3), time: "09:00", medicationId: 7, medicineName: "Current med", dosage: "5mg", status: "TAKEN" },
    { id: 5, date: utcDateOffset(-2), time: "20:00", medicationId: 7, medicineName: "Current med", dosage: "5mg", status: "MISSED" },
    { id: 6, date: utcDateOffset(-1), time: "08:00", medicationId: 7, medicineName: "Current med", dosage: "5mg", status: "SKIPPED" }
  ];
  const { accessToken } = await login(db);
  const response = await worker.fetch(authorized(`/api/health-reports?from=${from}&to=${to}`, accessToken), env(db));
  assert.equal(response.status, 200, JSON.stringify(await response.clone().json()));
  const report = await response.json() as any;
  assert.equal(report.from, from);
  assert.equal(report.to, to);
  assert.equal(report.patientName, "Patient");
  assert.equal(report.patientAge, null);
  assert.ok(report.generatedAtUtc);
  assert.equal(report.doseSummary.scheduled, 14);
  assert.equal(report.doseSummary.taken, 1);
  assert.equal(report.doseSummary.skipped, 1);
  assert.equal(report.doseSummary.missed, 1);
  assert.equal(report.doseSummary.pending, 11);
  assert.equal(report.doseSummary.adherencePercentage, 33.3);
  assert.equal(report.doseHistory.length, 3);
  assert.equal(report.doseHistory[0].status, "TAKEN");
  assert.equal(report.medications[0].schedule.length, 2);
  assert.equal(report.dailyTrend[0].pending, 2);
  assert.deepEqual(report.symptoms, []);
  assert.equal(report.medications[0].instructions, "After food");
  assert.equal(report.todayMedicines.length, 2);
  assert.equal(report.todayDate, to);
  assert.deepEqual(report.vitals[0], {
    recordedAt: new Date(`${utcDateOffset(-3)}T05:00:00+05:30`).toISOString(), bpSystolic: 118, bpDiastolic: 76,
    bloodSugar: null, weightKg: 64.5, heartRate: 72, temperatureC: 36.8, notes: "Recorded at home"
  });
  assert.deepEqual(report.bmi[0], {
    recordedAt: new Date(`${utcDateOffset(-3)}T05:00:00+05:30`).toISOString(), bmi: 22.4, category: "NORMAL", heightCm: 170, weightKg: 64.5
  });
  assert.match(report.disclaimer, /not a medical diagnosis/);
  assert.ok(db.calls.some(([sql, values]) => sql.includes("FROM symptom_entries WHERE user_id=?") && values[0] === patient.id));
  assert.ok(db.calls.some(([sql, values]) => sql.includes("FROM intake_logs l LEFT JOIN medications") && values[0] === patient.id));
  assert.ok(db.calls.some(([sql, values]) => sql.includes("FROM vital_records") && values[0] === patient.id));
  assert.ok(db.calls.some(([sql, values]) => sql.includes("FROM bmi_records") && values[0] === patient.id));
});

test("health report rejects invalid, reversed, future, and excessive date ranges before reading health data", async () => {
  const db = new RouteDbAdapter();
  const today = utcDateOffset(0);
  const tomorrow = utcDateOffset(1);
  const yesterday = utcDateOffset(-1);
  const tooEarly = utcDateOffset(-366);
  const { accessToken } = await login(db);
  for (const range of [
    "from=2026-02-30&to=2026-03-01",
    `from=${today}&to=${yesterday}`,
    `from=${tomorrow}&to=${tomorrow}`,
    `from=${tooEarly}&to=${today}`
  ]) {
    const response = await worker.fetch(authorized(`/api/health-reports?${range}`, accessToken), env(db));
    assert.equal(response.status, 400, range);
  }
  assert.equal(db.calls.some(([sql]) => sql.includes("FROM symptom_entries")), false);
});

test("doctor report includes each of today's scheduled doses with real states and no summary double count", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-15T09:30:00Z") });
  const db = new RouteDbAdapter();
  db.reportDoseRows = [];
  db.reportTodayRows = ["07:00", "08:00", "09:00", "10:00", "11:00", "12:00"].map(scheduled_time =>
    ({ id: 7, name: "Current med", dosage: "5mg", instructions: "After food", scheduled_time }));
  db.reportTodayLogs = [{ medication_id: 7, scheduled_time: "08:00", status: "TAKEN" },
    { medication_id: 7, scheduled_time: "11:00", status: "SKIPPED" }];
  db.reportTodayOccurrences = [{ medication_id: 7, scheduled_time: "12:00", state: "MISSED" }];
  const { accessToken } = await login(db);
  const response = await worker.fetch(authorized("/api/health-reports?from=2026-12-01&to=2026-12-10", accessToken), env(db));
  assert.equal(response.status, 200);
  const report = await response.json() as any;
  assert.equal(report.todayDate, "2026-12-15");
  assert.deepEqual(report.todayMedicines.map((dose: any) => dose.status), ["MISSED", "TAKEN", "PENDING", "UPCOMING", "SKIPPED", "MISSED"]);
  assert.equal(report.todayMedicines.every((dose: any) => dose.medicationId === 7 && dose.instructions === "After food"), true);
  assert.equal(report.doseSummary.taken, 0);
  assert.deepEqual(db.calls.find(([sql]) => sql.includes("AS scheduled_time") && sql.includes("FROM medications m JOIN medication_times"))?.[1], [patient.id, "2026-12-15", "2026-12-15"]);
});

test("doctor report rejects an all-time span over 366 days", async () => {
  const db = new RouteDbAdapter();
  const { accessToken } = await login(db);
  const to = dateOffsetInZone(0, "UTC");
  const response = await worker.fetch(authorized(`/api/health-reports?from=all&to=${to}`, accessToken), env(db));
  assert.equal(response.status, 400);
  assert.match((await response.json() as any).message, /366 days/);
});

test("today's report snapshot ignores past newly added slots and stale schedule versions", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-15T17:00:00Z") });
  const db = new RouteDbAdapter();
  db.reportTodayRows = [
    { id: 7, name: "Current med", dosage: "5mg", scheduled_time: "09:00", schedule_version: 2, schedule_effective_at: "2026-12-15T16:00:00Z" },
    { id: 7, name: "Current med", dosage: "5mg", scheduled_time: "19:00", schedule_version: 2, schedule_effective_at: "2026-12-15T16:00:00Z" }
  ];
  db.reportTodayOccurrences = [{ medication_id: 7, scheduled_time: "19:00", schedule_version: 1, state: "MISSED" }];
  const { accessToken } = await login(db);
  const response = await worker.fetch(authorized("/api/health-reports?from=2026-12-01&to=2026-12-15", accessToken), env(db));
  assert.equal(response.status, 200);
  const report = await response.json() as any;
  assert.deepEqual(report.todayMedicines.map((dose: any) => [dose.scheduledTime, dose.status]), [["19:00", "UPCOMING"]]);
});

test("all-time report begins on the patient's local day of the earliest UTC symptom", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-15T12:00:00Z") });
  class TimeZoneDb extends RouteDbAdapter {
    override async query(sql: string, values: unknown[] = []): Promise<any> {
      if (sql.includes("SELECT MIN(onset_at)")) { this.calls.push([sql, values]); return [[{ first_record: "2026-12-01T01:00:00Z" }], undefined]; }
      if (sql.includes("SELECT MIN(")) { this.calls.push([sql, values]); return [[{ first_record: "2026-12-15" }], undefined]; }
      return super.query(sql, values);
    }
  }
  const db = new TimeZoneDb();
  db.actor = { ...patient, time_zone: "America/Los_Angeles" };
  db.reportMedications = [];
  const { accessToken } = await login(db);
  const response = await worker.fetch(authorized("/api/health-reports?from=all&to=2026-12-15", accessToken), env(db));
  assert.equal(response.status, 200);
  assert.equal((await response.json() as any).from, "2026-11-30");
});

test("health report uses the persisted timezone for date boundaries and calculates age only from a stored birth date", async () => {
  const db = new RouteDbAdapter();
  db.actor = { ...patient, time_zone: "Asia/Kolkata", dob: "1990-01-01" };
  const to = utcDateOffset(0);
  const from = utcDateOffset(-6);
  const nextDay = new Date(`${to}T00:00:00Z`);
  nextDay.setUTCDate(nextDay.getUTCDate() + 1);
  const expectedFrom = new Date(`${from}T00:00:00+05:30`).toISOString().slice(0, 19).replace("T", " ");
  const expectedTo = new Date(`${nextDay.toISOString().slice(0, 10)}T00:00:00+05:30`).toISOString().slice(0, 19).replace("T", " ");
  const { accessToken } = await login(db);
  const response = await worker.fetch(authorized(`/api/health-reports?from=${from}&to=${to}`, accessToken), env(db));
  assert.equal(response.status, 200);
  const report = await response.json() as any;
  const todayInPatientZone = dateOffsetInZone(0, "Asia/Kolkata");
  const expectedAge = Number(todayInPatientZone.slice(0, 4)) - 1990 - (todayInPatientZone.slice(5) < "01-01" ? 1 : 0);
  assert.equal(report.patientAge, expectedAge);
  assert.equal(report.todayTimeZone, new Intl.DateTimeFormat("en", { timeZone: "Asia/Kolkata" }).resolvedOptions().timeZone);
  assert.equal(report.todayDate, dateOffsetInZone(0, "Asia/Kolkata"));
  for (const table of ["vital_records", "bmi_records"]) {
    const query = db.calls.find(([sql]) => sql.includes(`FROM ${table}`));
    assert.ok(query, `${table} should be included in the report`);
    assert.deepEqual(query[1], [patient.id, expectedFrom, expectedTo]);
  }
});

test("medication, push, and TAKEN routes execute through the database adapter", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-06-01T09:30:00Z") });
  const db = new RouteDbAdapter();
  const { accessToken } = await login(db);

  const add = await worker.fetch(authorized("/api/medications/add", accessToken, "POST", {
    name: "New med", dosage: "10mg", startDate: "2026-01-01", endDate: "2026-12-31", times: ["08:00"]
  }), env(db));
  assert.equal(add.status, 200);

  const today = await worker.fetch(authorized("/api/medications/today/1", accessToken), env(db));
  assert.equal(today.status, 200);
  assert.equal((await today.json() as any[])[0].id, 7);

  const update = await worker.fetch(authorized("/api/medications/7", accessToken, "PUT", { times: ["09:00", "13:00", "18:00"] }), env(db));
  assert.equal(update.status, 200);
  assert.deepEqual(db.calls.filter(([sql]) => sql.startsWith("INSERT INTO medication_times")).at(-1)?.[1],
    ["7", "09:00", "7", "13:00", "7", "18:00"]);
  assert.ok(db.calls.some(([sql]) => sql.includes("schedule_version=schedule_version+1")));
  assert.ok(db.calls.some(([sql]) => sql.includes("outcome='OBSOLETE'")));

  const mark = await worker.fetch(authorized("/api/logs/mark", accessToken, "POST", { medicationId: 7, date: "2026-06-01", time: "09:00", status: "TAKEN" }), env(db));
  assert.equal(mark.status, 200);
  assert.equal((await mark.json() as any).success, true);

  const subscribe = await worker.fetch(authorized("/api/push/subscribe", accessToken, "POST", { subscription: { endpoint: "https://push.example/1", keys: { p256dh: "BPXV", auth: "k9xO" } }, timeZone: "UTC" }), env(db));
  assert.equal(subscribe.status, 200);

  const remove = await worker.fetch(authorized("/api/medications/7", accessToken, "DELETE"), env(db));
  assert.equal(remove.status, 204);
});

test("Mark as Taken reports database persistence failures as server errors", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-06-01T09:30:00Z") });
  const db = new RouteDbAdapter();
  db.failIntakeLogInsert = Object.assign(new Error("Unknown column 'occurrence_id' in 'field list'"), { code: "ER_BAD_FIELD_ERROR", errno: 1054 });
  const { accessToken } = await login(db);
  const response = await worker.fetch(authorized("/api/logs/mark", accessToken, "POST", {
    medicationId: 7, date: "2026-06-01", time: "09:00", status: "TAKEN"
  }), env(db));
  assert.equal(response.status, 500);
  assert.deepEqual(await response.json(), { message: "Dose status could not be saved because of a server error. Please try again." });
});

test("background push test reports missing VAPID configuration without claiming delivery", async () => {
  const db = new RouteDbAdapter();
  const { accessToken } = await login(db);
  const response = await worker.fetch(authorized("/api/push/test", accessToken, "POST"), env(db));
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), {
    code: "VAPID_NOT_CONFIGURED",
    message: "Background push is unavailable because the Worker is missing its VAPID configuration."
  });
});

test("background push test identifies missing subscription storage before provider dispatch", async () => {
  const fixture = await webPushFixture();
  const db = new RouteDbAdapter();
  db.missingPushSubscriptionTable = true;
  const { accessToken } = await login(db);
  const response = await worker.fetch(authorized("/api/push/test", accessToken, "POST"), env(db, fixture.env));
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), {
    code: "PUSH_STORAGE_NOT_CONFIGURED",
    message: "Push subscription storage is not installed. Apply the notification database migration."
  });
  assert.ok(db.calls.some(([sql]) => sql.includes("SELECT id,endpoint,subscription_data FROM push_subscriptions")));
});

test("background push test submits through VAPID and records provider acceptance separately", async () => {
  const fixture = await webPushFixture();
  const db = new RouteDbAdapter();
  db.activePushSubscriptions = [{ id: 23, endpoint: fixture.subscription.endpoint, subscription_data: JSON.stringify(fixture.subscription) }];
  const { accessToken } = await login(db);
  const originalFetch = globalThis.fetch;
  let providerCalls = 0;
  globalThis.fetch = async (_input: any, init?: any) => {
    providerCalls++;
    assert.equal(init.method, "POST");
    return new Response(null, { status: 201 });
  };
  try {
    const response = await worker.fetch(authorized("/api/push/test", accessToken, "POST"), env(db, fixture.env));
    assert.equal(response.status, 200);
    const result = await response.json() as any;
    assert.equal(result.providerAcceptedCount, 1);
    assert.equal(result.attempts[0].outcome, "SENT");
    assert.equal(result.attempts[0].providerStatus, 201);
    assert.equal(result.attempts[0].ledgerRecorded, true);
    assert.equal(providerCalls, 1);
    assert.ok(db.calls.some(([sql]) => sql.includes("INSERT INTO push_delivery_attempts") && sql.includes("'TEST'")));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("today logs return a saved TAKEN dose for legacy schema without time_zone or medications.active", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-06-01T08:30:00Z") });
  class LegacyDoseDb extends RouteDbAdapter {
    savedLog: any = null;

    async query(statement: string, values: unknown[] = []): Promise<any> {
      if (statement.includes("FROM users WHERE id=?")) {
        this.calls.push([statement, values]);
        return [[{ ...patient, time_zone: null }], undefined];
      }
      if (statement.includes("FROM medications m JOIN medication_times") && statement.includes("m.active=1")) {
        this.calls.push([statement, values]);
        throw Object.assign(new Error("Unknown column 'm.active' in 'where clause'"), { code: "ER_BAD_FIELD_ERROR", errno: 1054 });
      }
      if (statement.includes("FROM medications m JOIN medication_times") && statement.includes("m.user_id=?")) {
        this.calls.push([statement, values]);
        return [[{ med_id: 7, med_name: this.medication.name, dosage: this.medication.dosage, time_of_day: "08:00:00" }], undefined];
      }
      if (statement.startsWith("INSERT INTO intake_logs")) {
        this.savedLog = { id: 11, medication_id: values[2], date: values[3], time: values[4], status: values[5] };
        return [{ insertId: 11, affectedRows: 1 }, undefined];
      }
      if (statement.startsWith("SELECT id, medication_id, DATE_FORMAT(date")) {
        this.calls.push([statement, values]);
        return [[this.savedLog && this.savedLog.date === values[1] ? this.savedLog : null].filter(Boolean), undefined];
      }
      return super.query(statement, values);
    }
  }

  const db = new LegacyDoseDb();
  const { accessToken } = await login(db);
  const mark = await worker.fetch(authorized("/api/logs/mark", accessToken, "POST", {
    medicationId: 7, date: "2026-06-01", time: "08:00", status: "TAKEN"
  }), env(db));
  assert.equal(mark.status, 200);
  assert.equal(db.savedLog?.status, "TAKEN");

  const today = await worker.fetch(authorized("/api/logs/today/1?date=2026-06-01", accessToken), env(db));
  assert.equal(today.status, 200);
  assert.deepEqual(await today.json(), [{
    id: 11,
    date: "2026-06-01",
    time: "08:00",
    medicationId: 7,
    medicationName: "Current med",
    dosage: "5mg",
    status: "TAKEN",
    occurrence_id: null,
    occurrence_state: null,
    snooze_until: null
  }]);
});

test("today logs degrade gracefully when dose_occurrences lacks snooze_until column", async () => {
  class MissingSnoozeColumnDb extends RouteDbAdapter {
    async query(statement: string, values: unknown[] = []): Promise<any> {
      if (statement.includes("FROM dose_occurrences") && statement.includes("snooze_until")) {
        this.calls.push([statement, values]);
        throw Object.assign(new Error("Unknown column 'snooze_until' in 'field list'"), { code: "ER_BAD_FIELD_ERROR", errno: 1054 });
      }
      if (statement.includes("FROM dose_occurrences") && !statement.includes("snooze_until")) {
        this.calls.push([statement, values]);
        return [[{ occurrence_id: 42, medication_id: 7, local_time: "08:00", state: "PENDING" }], undefined];
      }
      if (statement.includes("FROM medications m JOIN medication_times") && statement.includes("m.user_id=?")) {
        this.calls.push([statement, values]);
        return [[{ med_id: 7, med_name: this.medication.name, dosage: this.medication.dosage, time_of_day: "08:00:00" }], undefined];
      }
      if (statement.startsWith("SELECT id, medication_id, DATE_FORMAT(date")) {
        this.calls.push([statement, values]);
        return [[], undefined];
      }
      return super.query(statement, values);
    }
  }

  const db = new MissingSnoozeColumnDb();
  const { accessToken } = await login(db);
  const today = await worker.fetch(authorized("/api/logs/today/1?date=2026-10-31", accessToken), env(db));
  assert.equal(today.status, 200);
  assert.deepEqual(await today.json(), [{
    id: null,
    date: "2026-10-31",
    time: "08:00",
    medicationId: 7,
    medicationName: "Current med",
    dosage: "5mg",
    status: "PENDING",
    occurrence_id: 42,
    occurrence_state: "PENDING",
    snooze_until: null
  }]);
});

test("today read never writes or locks occurrences when Cron has not run", async () => {
  const now = new Date();
  const today = now.toISOString().slice(0, 10);
  const time = now.toISOString().slice(11, 16);
  class PendingDoseDb extends RouteDbAdapter {
    inserted = false;
    scheduleEffectiveAt: Date = new Date(now.getTime() - 86_400_000);
    override async query(sql: string, values: unknown[] = []): Promise<any> {
      if (sql.includes("FROM medications m JOIN medication_times") && sql.includes("m.user_id=?") && !sql.includes("FOR UPDATE"))
        return [[7, 8].map(med_id => ({ med_id, med_name: `Current med ${med_id}`, dosage: "5mg", schedule_version: 3,
          schedule_effective_at: this.scheduleEffectiveAt, time_of_day: `${time}:00` })), undefined];
      if (sql.startsWith("SELECT id, medication_id, DATE_FORMAT(date")) return [[], undefined];
      if (sql.includes("AS medication_id") && sql.includes("JOIN medication_times") && sql.includes("FOR UPDATE"))
        return [[7, 8].map(medication_id => ({ medication_id, schedule_version: 3, local_time: time })), undefined];
      if (sql.includes("SELECT id AS occurrence_id") && sql.includes("FROM dose_occurrences"))
        return [this.inserted ? [7, 8].map((medication_id, index) => ({ occurrence_id: 91 + index, medication_id, local_time: time, state: "PENDING", snooze_until: null })) : [], undefined];
      if (sql.includes("FROM dose_occurrences WHERE user_id=? AND local_date=?")) return [[], undefined];
      if (sql.startsWith("INSERT INTO dose_occurrences")) { this.calls.push([sql, values]); this.inserted = true; return [{ insertId: 91, affectedRows: 2 }, undefined]; }
      return super.query(sql, values);
    }
  }
  const db = new PendingDoseDb();
  const { accessToken } = await login(db);
  const beforeTodayRead = db.calls.length;
  const response = await worker.fetch(authorized(`/api/logs/today/1?date=${today}`, accessToken), env(db));
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json() as any[]).map(row => row.occurrence_id), [null, null]);
  assert.equal(db.inserted, false);
  assert.equal(db.calls.slice(beforeTodayRead).filter(([sql]) => /FOR UPDATE|INSERT INTO dose_occurrences/.test(sql)).length, 0,
    "a dashboard GET performs no write or locking read");

  const addedAfterSlot = new PendingDoseDb();
  addedAfterSlot.scheduleEffectiveAt = new Date(now.getTime() + 60_000);
  const laterSession = await login(addedAfterSlot);
  const lateResponse = await worker.fetch(authorized(`/api/logs/today/1?date=${today}`, laterSession.accessToken), env(addedAfterSlot));
  assert.equal(lateResponse.status, 200);
  assert.equal((await lateResponse.json() as any[])[0].occurrence_id, null);
  assert.equal(addedAfterSlot.inserted, false, "a past slot added later must not become a new occurrence");
});

test("dose receipt is a read-only, actor-scoped confirmation after a lost mark response", async () => {
  class ReceiptDb extends RouteDbAdapter {
    override async query(sql: string, values: unknown[] = []): Promise<any> {
      if (sql.startsWith("SELECT status FROM intake_logs WHERE marker_user_id=? AND medication_id=?")) {
        this.calls.push([sql, values]);
        return [[{ status: "TAKEN" }], undefined];
      }
      return super.query(sql, values);
    }
  }
  const db = new ReceiptDb();
  const { accessToken } = await login(db);
  const response = await worker.fetch(authorized("/api/logs/slot-status?medicationId=7&date=2026-12-14&time=09%3A00", accessToken), env(db));
  assert.equal(response.status, 200);
  assert.equal((await response.json() as any).status, "TAKEN");
  assert.deepEqual(db.calls.find(([sql]) => sql.startsWith("SELECT status FROM intake_logs"))?.[1],
    [patient.id, 7, "2026-12-14", "09:00:00"]);
  assert.equal(db.calls.some(([sql]) => /INSERT INTO|UPDATE intake_logs/.test(sql)), false);
});

test("a partially migrated missed-history table reports the required migration instead of HTTP 500", async () => {
  class PartialNotificationDb extends RouteDbAdapter {
    override async query(sql: string, values: unknown[] = []): Promise<any> {
      if (sql.includes("FROM missed_notifications WHERE user_id=?"))
        throw Object.assign(new Error("Unknown column 'dismissed_at' in 'field list'"),
          { code: "ER_BAD_FIELD_ERROR", errno: 1054 });
      return super.query(sql, values);
    }
  }
  const db = new PartialNotificationDb();
  const { accessToken } = await login(db);
  const response = await worker.fetch(authorized("/api/notifications/missed", accessToken), env(db));
  assert.equal(response.status, 503);
  assert.equal((await response.json() as any).message, "Missed notification migration is required.");
});

test("in-app event keys persist one account notification across repeated writes, reads and dismissal", async () => {
  class NotificationDb extends RouteDbAdapter {
    events: any[] = [];
    override async query(sql: string, values: unknown[] = []): Promise<any> {
      if (sql.startsWith("INSERT INTO in_app_notifications")) {
        this.calls.push([sql, values]);
        if (!this.events.some(row => row.eventKey === values[1])) this.events.push({
          id: this.events.length + 1, eventKey: values[1], type: values[2], title: values[3], body: values[4],
          createdAt: "2026-12-14T09:00:00Z", readAt: null, dismissedAt: null
        });
        return [{ affectedRows: 1 }, undefined];
      }
      if (sql.includes("FROM in_app_notifications WHERE user_id=? AND event_key=?"))
        return [this.events.filter(row => row.eventKey === values[1]), undefined];
      if (sql.includes("FROM in_app_notifications WHERE user_id=? ORDER BY"))
        return [this.events, undefined];
      if (sql.startsWith("UPDATE in_app_notifications SET read_at")) {
        const row = this.events.find(row => row.id === Number(values[0]));
        if (row) row.readAt = "2026-12-14T09:01:00Z";
        return [{ affectedRows: row ? 1 : 0 }, undefined];
      }
      if (sql.startsWith("UPDATE in_app_notifications SET dismissed_at")) {
        this.events.forEach(row => { row.dismissedAt = "2026-12-14T09:02:00Z"; });
        return [{ affectedRows: this.events.length }, undefined];
      }
      return super.query(sql, values);
    }
  }
  const db = new NotificationDb();
  const { accessToken } = await login(db);
  const event = { eventKey: "REMINDER:1:7:3:2026-12-14:09:00", type: "reminder", title: "Medicine", body: "Scheduled dose" };
  for (let i = 0; i < 2; i++) {
    const posted = await worker.fetch(authorized("/api/notifications/in-app", accessToken, "POST", event), env(db));
    assert.equal(posted.status, 200);
  }
  assert.equal(db.events.length, 1);
  const read = await worker.fetch(authorized("/api/notifications/in-app/1/read", accessToken, "POST"), env(db));
  assert.equal(read.status, 200);
  const relogin = await login(db);
  const fetched = await worker.fetch(authorized("/api/notifications/in-app", relogin.accessToken), env(db));
  const rows = await fetched.json() as any[];
  assert.equal(rows.length, 1);
  assert.ok(rows[0].readAt);
  const dismissed = await worker.fetch(authorized("/api/notifications/in-app/dismiss-all", accessToken, "POST"), env(db));
  assert.equal(dismissed.status, 200);
  const after = await worker.fetch(authorized("/api/notifications/in-app", accessToken), env(db));
  assert.ok((await after.json() as any[])[0].dismissedAt, "dismissal is a durable tombstone");
});

test("today logs returns HTTP 200 with empty array when user has zero scheduled medications even if snooze_until is missing", async () => {
  class EmptyMedsDb extends RouteDbAdapter {
    async query(statement: string, values: unknown[] = []): Promise<any> {
      if (statement.includes("FROM medications m JOIN medication_times") && statement.includes("m.user_id=?")) {
        this.calls.push([statement, values]);
        return [[], undefined];
      }
      if (statement.startsWith("SELECT id, medication_id, DATE_FORMAT(date")) {
        this.calls.push([statement, values]);
        return [[], undefined];
      }
      if (statement.includes("FROM dose_occurrences") && statement.includes("snooze_until")) {
        this.calls.push([statement, values]);
        throw Object.assign(new Error("Unknown column 'snooze_until' in 'field list'"), { code: "ER_BAD_FIELD_ERROR", errno: 1054 });
      }
      if (statement.includes("FROM dose_occurrences") && !statement.includes("snooze_until")) {
        this.calls.push([statement, values]);
        return [[], undefined];
      }
      return super.query(statement, values);
    }
  }

  const db = new EmptyMedsDb();
  const { accessToken } = await login(db);
  const today = await worker.fetch(authorized("/api/logs/today/1?date=2026-10-31", accessToken), env(db));
  assert.equal(today.status, 200);
  assert.deepEqual(await today.json(), []);
});

test("snooze route returns HTTP 503 instead of 500 when snooze_until column is missing", async () => {
  class MissingSnoozeColumnDb extends RouteDbAdapter {
    async query(statement: string, values: unknown[] = []): Promise<any> {
      if (statement.includes("SELECT id, user_id, medication_id, state, snooze_until FROM dose_occurrences")) {
        this.calls.push([statement, values]);
        throw Object.assign(new Error("Unknown column 'snooze_until' in 'field list'"), { code: "ER_BAD_FIELD_ERROR", errno: 1054 });
      }
      return super.query(statement, values);
    }
  }

  const db = new MissingSnoozeColumnDb();
  const { accessToken } = await login(db);
  const resp = await worker.fetch(authorized("/api/doses/42/snooze", accessToken, "POST", { minutes: 15 }), env(db));
  assert.equal(resp.status, 503);
  assert.deepEqual(await resp.json(), { message: "Snooze is not available on this deployment" });
});

test("medication ownership is enforced by the production update route", async () => {
  const db = new RouteDbAdapter();
  const { accessToken } = await login(db, caregiver.email);
  const response = await worker.fetch(authorized("/api/medications/7", accessToken, "PUT", { dosage: "changed" }), env(db));
  assert.equal(response.status, 403);
  assert.equal(db.calls.some(([sql]) => sql.startsWith("UPDATE medications SET")), false);
});
test("time-zone API saves valid zones and rejects invalid input", async () => {
  const db = new RouteDbAdapter();
  const { accessToken } = await login(db);
  const saved = await worker.fetch(authorized("/api/user/time-zone", accessToken, "PUT", { timeZone: "America/New_York" }), env(db));
  assert.equal(saved.status, 200);
  assert.equal((await saved.json() as any).timeZone, "America/New_York");
  const invalid = await worker.fetch(authorized("/api/user/time-zone", accessToken, "PUT", { timeZone: "not/a-zone" }), env(db));
  assert.equal(invalid.status, 400);
});

test("time-zone synchronization is idempotent and accepts a later valid zone change", async () => {
  const db = new RouteDbAdapter();
  const { accessToken } = await login(db);
  const canonicalKolkata = new Intl.DateTimeFormat("en-US", { timeZone: "Asia/Kolkata" }).resolvedOptions().timeZone;
  for (const timeZone of ["Asia/Kolkata", "Asia/Kolkata", "America/New_York"]) {
    const response = await worker.fetch(authorized("/api/user/time-zone", accessToken, "PUT", { timeZone }), env(db));
    assert.equal(response.status, 200);
    assert.equal((await response.json() as any).timeZone, timeZone === "Asia/Kolkata" ? canonicalKolkata : timeZone);
  }
  const writes = db.calls.filter(([sql]) => sql.startsWith("UPDATE users SET time_zone"));
  assert.deepEqual(writes.map(([, values]) => values[0]), [canonicalKolkata, canonicalKolkata, "America/New_York"]);
  assert.ok(writes.every(([, values]) => values[1] === patient.id));
});

test("missed batch commits one transition without waiting for push delivery", async () => {
  const db = new RouteDbAdapter();
  db.actor = { ...patient, time_zone: "Asia/Kolkata" };
  let occurrenceState = "PENDING";
  const baseQuery = db.query.bind(db);
  db.query = async (sql: string, values: unknown[] = []) => {
    if (sql.startsWith("UPDATE dose_occurrences SET state='MISSED'")) {
      if (occurrenceState !== "PENDING") return [{ affectedRows: 0 }, undefined];
      occurrenceState = "MISSED";
      return [{ affectedRows: 1 }, undefined];
    }
    if (sql.includes("FROM dose_occurrences o JOIN medications m") && sql.includes("o.state='PENDING'")) {
      return [occurrenceState === "PENDING" ? [{
        occurrence_id: 9, medication_id: 7, user_id: 1, schedule_version: 3,
        local_date: "2026-01-01", time_str: "08:00", scheduled_at_utc: "2026-01-01 02:30:00.000",
        medication_name: "Current med", dosage: "5mg"
      }] : [], undefined];
    }
    if (sql.includes("FROM push_delivery_attempts")) return [[], undefined];
    if (sql.includes("FROM missed_notifications n JOIN dose_occurrences")) return [[], undefined];
    return baseQuery(sql, values);
  };
  const { accessToken } = await login(db);
  const mutableWorker: any = worker;
  const originalSend = mutableWorker.sendDoseNotification;
  let dispatches = 0;
  mutableWorker.sendDoseNotification = async (_env: unknown, _db: unknown, dose: any) => {
    assert.equal(occurrenceState, "MISSED");
    assert.equal(db.commits, 1, "dispatch must start after the transaction commits");
    assert.equal(dose.event_type, "MISSED");
    dispatches++;
  };
  const envWithDb: any = { JWT_SECRET: "route-test-secret", TEST_DB_FACTORY: async () => db };
  const request = () => authorized("/api/logs/mark-missed-batch", accessToken, "POST", [
    { medicationId: 7, date: "2026-01-01", time: "08:00" }
  ]);
  try {
    const first = await worker.fetch(request(), envWithDb);
    assert.equal(first.status, 200);
    assert.deepEqual(await first.json(), { created: 1 });
    const lateOutbox = db.calls.find(([sql]) => sql.startsWith("INSERT IGNORE INTO missed_notifications"));
    assert.equal(lateOutbox?.[1].at(-1), "HISTORICAL", "opening an app hours late records the miss without a stale device push");
    assert.equal(dispatches, 0, "the HTTP reconciliation must not wait for provider delivery");
    await worker.processMissedDoses(envWithDb, new Date("2026-01-01T03:30:00Z"));
    const duplicate = await worker.fetch(request(), envWithDb);
    assert.equal(duplicate.status, 200);
    assert.deepEqual(await duplicate.json(), { created: 0 });
    assert.equal(dispatches, 0, "the scheduled outbox remains responsible for delivery");
  } finally {
    mutableWorker.sendDoseNotification = originalSend;
  }
});

test("missed batch does not transition before the server-side grace deadline", async () => {
  const db = new RouteDbAdapter();
  db.actor = { ...patient, time_zone: "Asia/Kolkata" };
  const { accessToken } = await login(db);
  const response = await worker.fetch(authorized("/api/logs/mark-missed-batch", accessToken, "POST", [
    { medicationId: 7, date: "2099-01-01", time: "08:00" }
  ]), env(db));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { created: 0 });
  assert.equal(db.calls.some(([sql]) => sql.startsWith("UPDATE dose_occurrences SET state='MISSED'")), false);
});

test("concurrent missed batch and Cron race produce one committed transition and dispatch", async () => {
  const db = new RouteDbAdapter();
  let occurrenceState = "PENDING";
  const baseQuery = db.query.bind(db);
  db.query = async (sql: string, values: unknown[] = []) => {
    if (sql.startsWith("UPDATE dose_occurrences SET state='MISSED'")) {
      if (occurrenceState !== "PENDING") return [{ affectedRows: 0 }, undefined];
      occurrenceState = "MISSED";
      return [{ affectedRows: 1 }, undefined];
    }
    if (sql.includes("FROM dose_occurrences o JOIN medications m") && sql.includes("o.state='PENDING'")) {
      return [[{ occurrence_id: 9, medication_id: 7, user_id: 1, schedule_version: 3, local_date: "2026-01-01", time_str: "08:00", scheduled_at_utc: "2026-01-01 08:00:00.000", medication_name: "Current med", dosage: "5mg" }], undefined];
    }
    if (sql.includes("FROM push_delivery_attempts")) return [[], undefined];
    if (sql.includes("FROM missed_notifications n JOIN dose_occurrences")) return [[], undefined];
    return baseQuery(sql, values);
  };
  const { accessToken } = await login(db);
  const mutableWorker: any = worker;
  const originalSend = mutableWorker.sendDoseNotification;
  let dispatches = 0;
  mutableWorker.sendDoseNotification = async (_env: unknown, _db: unknown, dose: any) => {
    assert.equal(occurrenceState, "MISSED");
    assert.ok(db.commits > 0, "notification must follow a commit");
    assert.equal(dose.event_type, "MISSED");
    dispatches++;
  };
  const envWithDb: any = { JWT_SECRET: "route-test-secret", TEST_DB_FACTORY: async () => db };
  try {
    const batch = worker.fetch(authorized("/api/logs/mark-missed-batch", accessToken, "POST", [
      { medicationId: 7, date: "2026-01-01", time: "08:00" }
    ]), envWithDb);
    const cron = worker.processMissedDoses(envWithDb, new Date("2026-01-01T09:00:00Z"));
    const [response] = await Promise.all([batch, cron]);
    assert.equal(response.status, 200);
    assert.equal(occurrenceState, "MISSED");
    assert.equal(dispatches, 1, "the conditional transition winner alone should initiate dispatch");
  } finally {
    mutableWorker.sendDoseNotification = originalSend;
  }
});

test("time-zone API reports missing schema without assigning a fallback zone", async () => {
  const db = new RouteDbAdapter();
  db.failTimeZoneUpdate = Object.assign(new Error("Unknown column 'time_zone' in 'field list'"), { code: "ER_BAD_FIELD_ERROR" });
  const { accessToken } = await login(db);
  const response = await worker.fetch(authorized("/api/user/time-zone", accessToken, "PUT", { timeZone: "Asia/Kolkata" }), env(db));
  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), {
    timeZone: null, schedulingAvailable: false, needsTimeZoneSetup: true,
    message: "Time-zone storage is not available yet; medication reminders cannot be scheduled until setup is completed."
  });
});

test("doctor report includes archived dose evidence without live medicine rows", async () => {
  const db = new RouteDbAdapter();
  const date = dateOffsetInZone(-1, "UTC");
  db.reportMedications = [];
  db.reportDoseRows = [];
  db.reportArchiveRows = [{ date, time: "09:00", medicationId: 44, medicineName: "Removed medicine", dosage: "5mg", status: "TAKEN" }];
  const { accessToken } = await login(db);
  const response = await worker.fetch(authorized(`/api/health-reports?from=${date}&to=${date}`, accessToken), env(db));
  assert.equal(response.status, 200);
  const report = await response.json() as any;
  assert.equal(report.doseHistory.length, 1);
  assert.equal(report.doseHistory[0].medicationName, "Removed medicine");
  assert.equal(report.doseSummary.scheduled, 1);
  assert.equal(report.doseSummary.taken, 1);
});

test("time-zone API preserves unrelated database errors", async () => {
  const db = new RouteDbAdapter();
  db.failTimeZoneUpdate = Object.assign(new Error("Database unavailable"), { code: "ER_CON_COUNT_ERROR" });
  const { accessToken } = await login(db);
  const response = await worker.fetch(authorized("/api/user/time-zone", accessToken, "PUT", { timeZone: "UTC" }), env(db));
  assert.equal(response.status, 500);
});

test("protected routes reject missing authorization before database writes", async () => {
  const db = new RouteDbAdapter();
  const response = await worker.fetch(new Request("https://dosebuddy.test/api/user/time-zone", { method: "PUT", body: JSON.stringify({ timeZone: "UTC" }) }), env(db));
  assert.equal(response.status, 401);
  assert.equal(db.calls.length, 0);
});

test("manual medication save accepts the browser payload and commits its schedule", async () => {
  const db = new RouteDbAdapter();
  const { accessToken } = await login(db);
  const response = await worker.fetch(authorized("/api/medications/add", accessToken, "POST", {
    userId: 999, name: "test", dosage: "1231", instructions: "", startDate: "2026-10-12", endDate: "2026-10-12", times: ["19:07"]
  }), env(db));
  assert.equal(response.status, 200);
  const medicationInsert = db.calls.find(([sql]) => sql.startsWith("INSERT INTO medications"));
  assert.deepEqual(medicationInsert?.[1], [patient.id, "test", "1231", "", "2026-10-12", "2026-10-12"]);
  assert.deepEqual(db.calls.find(([sql]) => sql.startsWith("INSERT INTO medication_times"))?.[1], [8, "19:07"]);
  assert.equal(db.commits, 1);
});

test("prescription medication save accepts default and multi-slot schedules for the authenticated actor", async () => {
  const db = new RouteDbAdapter();
  const { accessToken } = await login(db);
  const response = await worker.fetch(authorized("/api/medications/add", accessToken, "POST", {
    userId: 999, name: "Example (generic)", dosage: "10mg", instructions: "with food", startDate: "2026-10-12", endDate: "2026-11-11", times: ["08:00", "13:00", "18:00"]
  }), env(db));
  assert.equal(response.status, 200);
  assert.deepEqual(db.calls.find(([sql]) => sql.startsWith("INSERT INTO medications"))?.[1], [patient.id, "Example (generic)", "10mg", "with food", "2026-10-12", "2026-11-11"]);
  assert.deepEqual(db.calls.filter(([sql]) => sql.startsWith("INSERT INTO medication_times")).map(([, values]) => values), [[8, "08:00", 8, "13:00", 8, "18:00"]]);
});

test("medication create rejects malformed schedules before database writes", async () => {
  for (const payload of [
    { name: "test", dosage: "1", startDate: "2026-02-30", endDate: "2026-03-01", times: ["08:00"] },
    { name: "test", dosage: "1", startDate: "2026-03-02", endDate: "2026-03-01", times: ["08:00"] },
    { name: "test", dosage: "1", startDate: "2026-03-01", endDate: "2026-03-01", times: [] },
    { name: "test", dosage: "1", startDate: "2026-03-01", endDate: "2026-03-01", times: ["08:00", "08:00"] },
    { name: "test", dosage: "1", startDate: "2026-03-01", endDate: "2026-03-01", times: ["25:00"] }
  ]) {
    const db = new RouteDbAdapter();
    const { accessToken } = await login(db);
    const callsBeforeAdd = db.calls.length;
    const response = await worker.fetch(authorized("/api/medications/add", accessToken, "POST", payload), env(db));
    assert.equal(response.status, 400);
    assert.equal(db.calls.slice(callsBeforeAdd).some(([sql]) => !sql.includes("FROM users WHERE id=?")), false);
  }
});

test("today route honors ?date= and no longer hides the list when time_zone is NULL", async () => {
  // Reproduces the production bug: a user whose stored time_zone is NULL used to get [].
  const nullZonePatient = { id: 1, email: "patient@example.test", password_hash: "password123", name: "Patient", role: "PATIENT", time_zone: null, accepted_terms: 1 };
  class NullZoneAdapter extends RouteDbAdapter {
    medication = { id: 7, user_id: 1, name: "Current med", dosage: "5mg", instructions: null, start_date: "2026-10-13", end_date: "2026-10-13", active: 1, schedule_version: 3 };
    async query(statement: string, values: unknown[] = []): Promise<any> {
      if (statement.includes("FROM users WHERE email=?") || statement.includes("FROM users WHERE id=?")) {
        this.calls.push([statement, values]);
        return [[nullZonePatient], undefined];
      }
      if (statement.includes("JSON_ARRAYAGG") && statement.includes("FROM medications")) {
        this.calls.push([statement, values]);
        // Honor the date comparison the handler passes so an out-of-range date yields [].
        const compareDate = String(values[1]);
        const inRange = this.medication.start_date <= compareDate && compareDate <= this.medication.end_date;
        return [inRange ? [{ ...this.medication, times: [{ id: 1, timeOfDay: "08:00:00" }] }] : [], undefined];
      }
      return super.query(statement, values);
    }
  }

  const db = new NullZoneAdapter();
  const { accessToken } = await login(db);

  const inRange = await worker.fetch(authorized("/api/medications/today/1?date=2026-10-13", accessToken), env(db));
  assert.equal(inRange.status, 200);
  const inRangeBody = await inRange.json() as any[];
  assert.equal(inRangeBody.length, 1);
  assert.equal(inRangeBody[0].id, 7);
  // The date reached the SQL comparison params.
  const todayCall = db.calls.find(([sql]) => sql.includes("JSON_ARRAYAGG"));
  assert.deepEqual(todayCall?.[1], [1, "2026-10-13", "2026-10-13"]);

  const outOfRange = await worker.fetch(authorized("/api/medications/today/1?date=2026-10-12", accessToken), env(db));
  assert.equal(outOfRange.status, 200);
  assert.deepEqual(await outOfRange.json(), []);

  const badFormat = await worker.fetch(authorized("/api/medications/today/1?date=13-10-2026", accessToken), env(db));
  assert.equal(badFormat.status, 400);
});

test("today route falls back to legacy medication schema after a successful add", async () => {
  class LegacyMedicationSchemaAdapter extends RouteDbAdapter {
    createdMedication: any = null;
    createdTimes: string[] = [];
    async query(statement: string, values: unknown[] = []): Promise<any> {
      if (statement.includes("JSON_ARRAYAGG") && statement.includes("m.active=1")) {
        this.calls.push([statement, values]);
        throw Object.assign(new Error("Unknown column 'm.active' in 'where clause'"), { code: "ER_BAD_FIELD_ERROR" });
      }
      if (statement.startsWith("INSERT INTO medications") && statement.includes("schedule_version")) {
        this.calls.push([statement, values]);
        throw Object.assign(new Error("Unknown column 'schedule_version' in 'field list'"), { code: "ER_BAD_FIELD_ERROR" });
      }
      if (statement.startsWith("INSERT INTO medications")) {
        const result = await super.query(statement, values);
        this.createdMedication = {
          id: 8, user_id: values[0], name: values[1], dosage: values[2], instructions: values[3],
          start_date: values[4], end_date: values[5], times: []
        };
        return result;
      }
      if (statement.startsWith("INSERT INTO medication_times")) {
        this.createdTimes.push(String(values[1]));
        return super.query(statement, values);
      }
      if (statement.includes("JSON_ARRAYAGG") && !statement.includes("m.active=1")) {
        this.calls.push([statement, values]);
        const compareDate = String(values[1]);
        const baseInRange = this.medication.start_date <= compareDate && compareDate <= this.medication.end_date;
        const created = this.createdMedication && this.createdMedication.start_date <= compareDate && compareDate <= this.createdMedication.end_date
          ? [{ ...this.createdMedication, times: this.createdTimes.map((time, index) => ({ id: index + 2, timeOfDay: `${time}:00` })) }]
          : [];
        return [[...(baseInRange ? [{ ...this.medication, times: [{ id: 1, timeOfDay: "08:00:00" }] }] : []), ...created], undefined];
      }
      return super.query(statement, values);
    }
  }

  const db = new LegacyMedicationSchemaAdapter();
  const { accessToken } = await login(db);
  const add = await worker.fetch(authorized("/api/medications/add", accessToken, "POST", {
    name: "Legacy test med", dosage: "1 tablet", startDate: "2026-10-14", endDate: "2026-10-14", times: ["23:59"]
  }), env(db));
  assert.equal(add.status, 200);
  const response = await worker.fetch(authorized("/api/medications/today/1?date=2026-10-14", accessToken), env(db));
  assert.equal(response.status, 200);
  const body = await response.json() as any[];
  assert.equal(body.filter(med => med.id === 8).length, 1);
  assert.equal(body.find(med => med.id === 8).times[0].timeOfDay, "23:59:00");
  assert.ok(db.calls.some(([sql]) => sql.startsWith("INSERT INTO medications") && sql.includes("schedule_version")));
  assert.ok(db.calls.some(([sql]) => sql.startsWith("INSERT INTO medications") && !sql.includes("schedule_version")));
  assert.ok(db.calls.some(([sql, values]) => sql.includes("JSON_ARRAYAGG") && !sql.includes("m.active=1") && values[1] === "2026-10-14"));
});

test("GET /api/user/time-zone returns the stored zone instead of a 500", async () => {
  const db = new RouteDbAdapter();
  const { accessToken } = await login(db);
  const response = await worker.fetch(authorized("/api/user/time-zone", accessToken), env(db));
  assert.equal(response.status, 200);
  assert.equal((await response.json() as any).timeZone, "UTC");
});

test("signup defaults time_zone to UTC and honors a valid body zone", async () => {
  // The signup path first checks for an existing email; this adapter reports none so the INSERT runs.
  class SignupAdapter extends RouteDbAdapter {
    selectedLanguage = "en";
    async query(statement: string, values: unknown[] = []): Promise<any> {
      if (statement.startsWith("SELECT id FROM users WHERE email=?")) {
        this.calls.push([statement, values]);
        return [[], undefined];
      }
      if (statement.startsWith("SELECT id FROM auth_otp_challenges")) {
        this.calls.push([statement, values]);
        return [[{ id: 9 }], undefined];
      }
      if (statement.startsWith("SELECT * FROM users WHERE id=?")) {
        this.calls.push([statement, values]);
        const createdUser: any = { ...patient, id: 42, time_zone: String(values[0]) };
        if (!this.missingLanguageColumn) createdUser.language_code = this.selectedLanguage;
        return [[createdUser], undefined];
      }
      if (statement.startsWith("UPDATE users SET language_code=")) {
        this.calls.push([statement, values]);
        if (this.missingLanguageColumn) throw Object.assign(new Error("Unknown column 'language_code'"), { code: "ER_BAD_FIELD_ERROR" });
        this.selectedLanguage = String(values[0]);
        return [{ affectedRows: 1 }, undefined];
      }
      return super.query(statement, values);
    }
  }

  const db = new SignupAdapter();
  const unverified = await worker.fetch(new Request("https://dosebuddy.test/api/auth/signup", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "New", email: "new@example.test", password: "password123", acceptedTerms: true })
  }), env(db, { OTP_HMAC_SECRET: "disposable-test-secret" }));
  assert.equal(unverified.status, 403);
  assert.ok(!db.calls.some(([sql]) => sql.startsWith("INSERT INTO users")));
  const defaulted = await worker.fetch(new Request("https://dosebuddy.test/api/auth/signup", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "New", email: "new@example.test", password: "password123", registrationTicket: "verified-ticket", acceptedTerms: true })
  }), env(db, { OTP_HMAC_SECRET: "disposable-test-secret" }));
  assert.equal(defaulted.status, 200);
  const defaultInsert = db.calls.find(([sql]) => sql.startsWith("INSERT INTO users"));
  assert.equal(defaultInsert?.[1][10], "UTC");

  const db2 = new SignupAdapter();
  const zoned = await worker.fetch(new Request("https://dosebuddy.test/api/auth/signup", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "New", email: "new2@example.test", password: "password123", timeZone: "America/New_York", registrationTicket: "verified-ticket", acceptedTerms: true })
  }), env(db2, { OTP_HMAC_SECRET: "disposable-test-secret" }));
  assert.equal(zoned.status, 200);
  const zonedInsert = db2.calls.find(([sql]) => sql.startsWith("INSERT INTO users"));
  assert.equal(zonedInsert?.[1][10], "America/New_York");

  const db3 = new SignupAdapter();
  const localized = await worker.fetch(new Request("https://dosebuddy.test/api/auth/signup", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "New", email: "new3@example.test", password: "password123", language: "te", registrationTicket: "verified-ticket", acceptedTerms: true })
  }), env(db3, { OTP_HMAC_SECRET: "disposable-test-secret" }));
  assert.equal(localized.status, 200);
  assert.equal((await localized.json() as any).language, "te");
  assert.equal(db3.selectedLanguage, "te");

  const db4 = new SignupAdapter();
  db4.missingLanguageColumn = true;
  const legacy = await worker.fetch(new Request("https://dosebuddy.test/api/auth/signup", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "New", email: "new4@example.test", password: "password123", language: "te", registrationTicket: "verified-ticket", acceptedTerms: true })
  }), env(db4, { OTP_HMAC_SECRET: "disposable-test-secret" }));
  assert.equal(legacy.status, 200);
  assert.equal(db4.selectedLanguage, "en", "legacy schema does not pretend the preference synchronized");
  assert.equal((await legacy.json() as any).languageSyncAvailable, false);
});

test("medication create retries with the legacy schema after notification-column failure", async () => {
  const db = new RouteDbAdapter();
  db.failMedicationInsert = Object.assign(new Error("Unknown column 'active' in 'field list'"), { code: "ER_BAD_FIELD_ERROR" });
  const { accessToken } = await login(db);
  const response = await worker.fetch(authorized("/api/medications/add", accessToken, "POST", {
    name: "test", dosage: "1", startDate: "2026-03-01", endDate: "2026-03-01", times: ["08:00"]
  }), env(db));
  assert.equal(response.status, 200);
  assert.deepEqual(
    db.calls.filter(([sql]) => sql.startsWith("INSERT INTO medications")).map(([sql, values]) => [sql, values]),
    [
      ["INSERT INTO medications (user_id,name,dosage,instructions,start_date,end_date,active,schedule_version) VALUES (?,?,?,?,?,?,1,1)", [patient.id, "test", "1", null, "2026-03-01", "2026-03-01"]],
      ["INSERT INTO medications (user_id,name,dosage,instructions,start_date,end_date) VALUES (?,?,?,?,?,?)", [patient.id, "test", "1", null, "2026-03-01", "2026-03-01"]]
    ]
  );
  assert.equal(db.rollbacks, 1);
  assert.equal(db.commits, 1);
});

// ── FEAT-001: subscribe upsert, health endpoint, test rate limit, explainFailure ──

const validSubscription = {
  endpoint: "https://push.example/endpoint-A",
  keys: { p256dh: "BPXVabc123", auth: "k9xO_auth" }
};

test("push subscribe takes ownership via UPDATE and leaves other devices untouched", async () => {
  // Endpoint already exists (owned by another user); UPDATE matches one row, so no INSERT.
  class SubscribeAdapter extends RouteDbAdapter {
    updateValues: unknown[] | null = null;
    insertValues: unknown[] | null = null;
    deactivations: unknown[][] = [];
    async query(statement: string, values: unknown[] = []): Promise<any> {
      if (statement.startsWith("UPDATE push_subscriptions SET user_id=?")) {
        this.calls.push([statement, values]);
        this.updateValues = values;
        return [{ affectedRows: 1 }, undefined];
      }
      if (statement.startsWith("INSERT INTO push_subscriptions")) {
        this.calls.push([statement, values]);
        this.insertValues = values;
        return [{ insertId: 50, affectedRows: 1 }, undefined];
      }
      if (statement.startsWith("UPDATE push_subscriptions SET active = 0") || statement.includes("SET active=0")) {
        this.deactivations.push(values);
        return [{ affectedRows: 1 }, undefined];
      }
      return super.query(statement, values);
    }
  }
  const db = new SubscribeAdapter();
  const { accessToken } = await login(db);
  const response = await worker.fetch(authorized("/api/push/subscribe", accessToken, "POST", {
    subscription: validSubscription, timeZone: "UTC"
  }, { "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/130.0.0.0 Safari/537.36" }), env(db));
  assert.equal(response.status, 200);
  // UPDATE took ownership for the authenticated actor by full-value endpoint equality.
  assert.deepEqual(db.updateValues, [patient.id, JSON.stringify({ ...validSubscription, dosebuddyDeviceLabel: "Windows · Chrome" }), validSubscription.endpoint]);
  // A matched UPDATE means no INSERT and no deactivation of any other device/row.
  assert.equal(db.insertValues, null);
  assert.equal(db.deactivations.length, 0);
  assert.equal(db.commits, 1);
});

test("push subscribe inserts a new row when no endpoint matches", async () => {
  class SubscribeInsertAdapter extends RouteDbAdapter {
    insertValues: unknown[] | null = null;
    async query(statement: string, values: unknown[] = []): Promise<any> {
      if (statement.startsWith("UPDATE push_subscriptions SET user_id=?")) {
        this.calls.push([statement, values]);
        return [{ affectedRows: 0 }, undefined];
      }
      if (statement.startsWith("INSERT INTO push_subscriptions")) {
        this.calls.push([statement, values]);
        this.insertValues = values;
        return [{ insertId: 51, affectedRows: 1 }, undefined];
      }
      return super.query(statement, values);
    }
  }
  const db = new SubscribeInsertAdapter();
  const { accessToken } = await login(db);
  const response = await worker.fetch(authorized("/api/push/subscribe", accessToken, "POST", {
    subscription: validSubscription
  }, { "user-agent": "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/130.0.0.0 Mobile Safari/537.36" }), env(db));
  assert.equal(response.status, 200);
  assert.deepEqual(db.insertValues, [patient.id, validSubscription.endpoint, JSON.stringify({ ...validSubscription, dosebuddyDeviceLabel: "Android · Chrome" })]);
  assert.equal(db.commits, 1);
});

test("push subscribe rejects non-https endpoints and missing keys with a generic message", async () => {
  const bad = [
    { endpoint: "http://push.example/x", keys: { p256dh: "a", auth: "b" } },
    { endpoint: "not-a-url", keys: { p256dh: "a", auth: "b" } },
    { endpoint: "https://push.example/x" },
    { endpoint: "https://push.example/x", keys: { p256dh: "", auth: "b" } },
    { endpoint: "https://push.example/x", keys: { p256dh: "a", auth: "" } },
    { endpoint: "https://push.example/x", keys: { p256dh: "has space", auth: "b" } }
  ];
  for (const subscription of bad) {
    const db = new RouteDbAdapter();
    const { accessToken } = await login(db);
    const response = await worker.fetch(authorized("/api/push/subscribe", accessToken, "POST", { subscription }), env(db));
    assert.equal(response.status, 400);
    const body = await response.json() as any;
    assert.equal(body.message, "Invalid push subscription");
    // Nothing about the rejected value is echoed back, and no subscription row is written.
    const serialized = JSON.stringify(body);
    assert.equal(serialized.includes("push.example"), false);
    assert.equal(db.calls.some(([sql]) => sql.includes("INTO push_subscriptions") || sql.startsWith("UPDATE push_subscriptions SET user_id=?")), false);
  }
});

test("push subscribe rolls back and never trusts a client-supplied user id on failure", async () => {
  class SubscribeFailAdapter extends RouteDbAdapter {
    async query(statement: string, values: unknown[] = []): Promise<any> {
      if (statement.startsWith("UPDATE push_subscriptions SET user_id=?")) {
        this.calls.push([statement, values]);
        throw Object.assign(new Error("Deadlock mid-upsert"), { code: "ER_LOCK_DEADLOCK" });
      }
      return super.query(statement, values);
    }
  }
  const db = new SubscribeFailAdapter();
  const { accessToken } = await login(db);
  const response = await worker.fetch(authorized("/api/push/subscribe", accessToken, "POST", {
    userId: 999, subscription: validSubscription
  }), env(db));
  assert.equal(response.status, 500);
  assert.equal(db.rollbacks, 1);
  assert.equal(db.commits, 0);
  // The ownership UPDATE always binds the authenticated actor.id, never a client value.
  const upsert = db.calls.find(([sql]) => sql.startsWith("UPDATE push_subscriptions SET user_id=?"));
  assert.equal(upsert?.[1][0], patient.id);
});

// ── Health endpoint ──────────────────────────────────────────────────────────

class HealthAdapter extends RouteDbAdapter {
  activeSubCount = 1;
  deviceRows: any[] = [{ id: 11, active: 1, created_at: "2026-01-01T07:00:00.000Z" }];
  deviceAttemptRows: any[] = [];
  dispatchRows: any[] = [];
  testRows: any[] = [];
  failureRows: any[] = [];
  missingLedgerTable = false;
  async query(statement: string, values: unknown[] = []): Promise<any> {
    if (statement.includes("SELECT id,active,created_at,updated_at,subscription_data FROM push_subscriptions")) {
      this.calls.push([statement, values]);
      return [this.deviceRows, undefined];
    }
    if (statement.includes("SELECT id,subscription_id,event_type,outcome,attempted_at,provider_status,error_category")) {
      this.calls.push([statement, values]);
      if (this.missingLedgerTable) {
        throw Object.assign(new Error("Table 'dosebuddy_test.push_delivery_attempts' doesn't exist"), { code: "ER_NO_SUCH_TABLE", errno: 1146 });
      }
      return [this.deviceAttemptRows, undefined];
    }
    if (statement.includes("COUNT(*) AS c FROM push_subscriptions")) {
      this.calls.push([statement, values]);
      return [[{ c: this.activeSubCount }], undefined];
    }
    if (statement.includes("FROM push_delivery_attempts")) {
      this.calls.push([statement, values]);
      if (this.missingLedgerTable) {
        throw Object.assign(new Error("Table 'dosebuddy_test.push_delivery_attempts' doesn't exist"), { code: "ER_NO_SUCH_TABLE", errno: 1146 });
      }
      if (statement.includes("event_type='TEST'")) return [this.testRows, undefined];
      if (statement.includes("outcome IN ('RETRY'")) return [this.failureRows, undefined];
      return [this.dispatchRows, undefined];
    }
    return super.query(statement, values);
  }
}

test("health endpoint returns evidence only with no status field and redacts sensitive data", async () => {
  const db = new HealthAdapter();
  db.activeSubCount = 2;
  db.dispatchRows = [{ outcome: "SENT", event_type: "REMINDER", attempted_at: "2026-01-01T08:00:00.000Z", provider_status: 201 }];
  db.testRows = [{ outcome: "SENT", attempted_at: "2026-01-01T07:59:00.000Z", provider_status: 201 }];
  db.failureRows = [{ outcome: "RETRY", error_category: "provider", attempted_at: "2026-01-01T07:50:00.000Z" }];
  const { accessToken } = await login(db);
  const response = await worker.fetch(authorized("/api/notifications/health/1", accessToken), env(db, { VAPID_PUBLIC_KEY: "pub", VAPID_PRIVATE_KEY: "priv", VAPID_EMAIL: "a@b.c" }));
  assert.equal(response.status, 200);
  const body = await response.json() as any;
  assert.equal("status" in body, false, "server must not resolve the §5.2 enum");
  assert.deepEqual(body.subscription, { exists: true, active: true, count: 2 });
  assert.equal(body.vapidConfigured, true);
  assert.equal(body.lastDispatch.outcome, "SENT");
  assert.equal(body.lastDispatch.eventType, "REMINDER");
  assert.equal(body.lastTest.outcome, "SENT");
  assert.equal(body.recentFailures[0].explanation, "The push service was busy; DoseBuddy will try again shortly.");
  assert.equal(body.actionRequired, true);
  // No endpoint/token/key/medication detail anywhere in the payload.
  const serialized = JSON.stringify(body);
  for (const leak of ["endpoint", "subscription_data", "p256dh", "auth", "Current med"]) {
    assert.equal(serialized.includes(leak), false, `response leaked ${leak}`);
  }
});

test("health endpoint shows safe independent device outcomes without subscription endpoints", async () => {
  const db = new HealthAdapter();
  db.activeSubCount = 2;
  db.deviceRows = [
    { id: 11, active: 1, created_at: "2026-01-01T07:00:00.000Z", subscription_data: JSON.stringify({ dosebuddyDeviceLabel: "Windows · Chrome", endpoint: "https://private.example/sub/one", keys: { p256dh: "secret" } }) },
    { id: 12, active: 1, created_at: "2026-01-01T07:05:00.000Z", subscription_data: JSON.stringify({ dosebuddyDeviceLabel: "Android · Chrome", endpoint: "https://private.example/sub/two", keys: { p256dh: "secret" } }) }
  ];
  db.deviceAttemptRows = [
    { id: 91, subscription_id: 11, event_type: "REMINDER", outcome: "SENT", attempted_at: "2026-01-01T08:00:00.000Z", provider_status: 201 },
    { id: 92, subscription_id: 12, event_type: "REMINDER", outcome: "RETRY", attempted_at: "2026-01-01T08:00:01.000Z", provider_status: 503, error_category: "provider" }
  ];
  const { accessToken } = await login(db);
  const response = await worker.fetch(authorized("/api/notifications/health/1", accessToken), env(db));
  const body = await response.json() as any;
  assert.equal(body.devices.length, 2);
  assert.match(body.devices[0].label, /Windows · Chrome/);
  assert.match(body.devices[1].label, /Android · Chrome/);
  assert.equal(body.devices[0].lastOutcome, "SENT");
  assert.equal(body.devices[0].providerStatus, 201);
  assert.equal(body.devices[0].displayConfirmed, false);
  assert.equal(body.devices[1].lastOutcome, "RETRY");
  assert.equal(body.devices[1].failureExplanation, "The push service was busy; DoseBuddy will try again shortly.");
  const serialized = JSON.stringify(body);
  assert.doesNotMatch(serialized, /subscription_data|p256dh|endpoint|auth-secret/i);
  assert.match(serialized, /"attemptReference":"92"/);
});

test("health vapidConfigured uses the three-key predicate", async () => {
  const db = new HealthAdapter();
  const { accessToken } = await login(db);
  const partial = await worker.fetch(authorized("/api/notifications/health/1", accessToken), env(db, { VAPID_PUBLIC_KEY: "pub", VAPID_PRIVATE_KEY: "priv" }));
  assert.equal((await partial.json() as any).vapidConfigured, false);
  const full = await worker.fetch(authorized("/api/notifications/health/1", accessToken), env(db, { VAPID_PUBLIC_KEY: "pub", VAPID_PRIVATE_KEY: "priv", VAPID_EMAIL: "a@b.c" }));
  assert.equal((await full.json() as any).vapidConfigured, true);
});

test("health endpoint excludes TEST from lastDispatch/recentFailures but surfaces it in lastTest", async () => {
  const db = new HealthAdapter();
  db.activeSubCount = 1;
  db.dispatchRows = []; // the only recent real-reminder row is absent
  db.testRows = [{ outcome: "FAILED", attempted_at: "2026-01-01T09:00:00.000Z", provider_status: 400 }];
  db.failureRows = []; // TEST failures never populate recentFailures
  const { accessToken } = await login(db);
  const response = await worker.fetch(authorized("/api/notifications/health/1", accessToken), env(db));
  const body = await response.json() as any;
  assert.equal(body.lastDispatch, null);
  assert.deepEqual(body.recentFailures, []);
  assert.equal(body.lastTest.outcome, "FAILED");
  // The dispatch/failure queries filter to REMINDER/MISSED only.
  assert.ok(db.calls.some(([sql]) => sql.includes("event_type IN ('REMINDER','MISSED') ORDER BY")));
  assert.ok(db.calls.some(([sql]) => sql.includes("outcome IN ('RETRY','EXPIRED','FAILED','UNCERTAIN')")));
});

test("health endpoint returns 403 for a non-owner and for a missing target (indistinguishable)", async () => {
  // A second patient (id 3) the caregiver fixture is NOT linked to.
  class OtherUserAdapter extends HealthAdapter {
    async query(statement: string, values: unknown[] = []): Promise<any> {
      if (statement.includes("FROM users WHERE id=?") && Number(values[0]) === 3) {
        this.calls.push([statement, values]);
        return [[{ id: 3, email: "other@example.test", role: "PATIENT", time_zone: "UTC" }], undefined];
      }
      if (statement.includes("FROM users WHERE id=?") && Number(values[0]) === 404) {
        this.calls.push([statement, values]);
        return [[], undefined]; // missing target
      }
      return super.query(statement, values);
    }
  }
  const db = new OtherUserAdapter();
  const { accessToken } = await login(db);
  const nonOwner = await worker.fetch(authorized("/api/notifications/health/3", accessToken), env(db));
  assert.equal(nonOwner.status, 403);
  assert.deepEqual(await nonOwner.json(), { message: "Access denied" });
  const missing = await worker.fetch(authorized("/api/notifications/health/404", accessToken), env(db));
  assert.equal(missing.status, 403);
  assert.deepEqual(await missing.json(), { message: "Access denied" });
});

test("legacy patient_email does not authorize caregiver health access", async () => {
  const db = new HealthAdapter();
  const { accessToken } = await login(db, caregiver.email);
  const response = await worker.fetch(authorized("/api/notifications/health/1", accessToken), env(db, { VAPID_PUBLIC_KEY: "pub", VAPID_PRIVATE_KEY: "priv", VAPID_EMAIL: "a@b.c" }));
  assert.equal(response.status, 403);
  assert.deepEqual(await response.json(), { message: "Access denied" });
});

test("caregiver medication access requires an active schedule grant for the exact patient", async () => {
  class ExplicitGrantAdapter extends RouteDbAdapter {
    granted = false;
    async query(statement: string, values: unknown[] = []) {
      if (statement.includes("FROM caregiver_relationships")) {
        assert.deepEqual(values, [caregiver.id, patient.id]);
        return [this.granted ? [{ id: 9 }] : [], undefined];
      }
      return super.query(statement, values);
    }
  }
  const db = new ExplicitGrantAdapter();
  const { accessToken } = await login(db, caregiver.email);
  const request = () => authorized("/api/medications/today/1?date=2026-10-31", accessToken);
  const denied = await worker.fetch(request(), env(db));
  assert.equal(denied.status, 403);
  db.granted = true;
  const allowed = await worker.fetch(request(), env(db));
  assert.equal(allowed.status, 200);
  assert.ok(db.calls.some(([sql, values]) => sql.includes("FROM medications m") && values[0] === patient.id));
});

test("recent activity returns only granted patient medication events to a caregiver", async () => {
  class SharedActivityDb extends RouteDbAdapter {
    grant = false;
    override async query(sql: string, values: unknown[] = []): Promise<any> {
      if (sql.includes("FROM caregiver_relationships WHERE caregiver_user_id=?")) {
        assert.deepEqual(values, [caregiver.id, patient.id]);
        return [this.grant ? [{ id: 9 }] : [], undefined];
      }
      if (sql.includes("FROM activities WHERE user_id=?")) {
        assert.equal(values[0], patient.id);
        assert.match(sql, /type IN/);
        assert.match(sql, /DOSE_TAKEN/);
        assert.doesNotMatch(sql, /AI_HEALTH_ASSISTANCE/);
        return [[{ type: "DOSE_TAKEN", message: "Dose recorded" }], undefined];
      }
      return super.query(sql, values);
    }
  }
  const db = new SharedActivityDb();
  const { accessToken } = await login(db, caregiver.email);
  const request = () => authorized("/api/activities/recent/1?limit=10", accessToken);
  assert.equal((await worker.fetch(request(), env(db))).status, 403);
  db.grant = true;
  const response = await worker.fetch(request(), env(db));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), [{ type: "DOSE_TAKEN", message: "Dose recorded" }]);
});

test("health report includes owned water entries and daily goal completion", async () => {
  const db = new RouteDbAdapter();
  const date = utcDateOffset(-2);
  db.reportWaterGoal = 1800;
  db.reportWaterClinicianLimit = true;
  db.reportWaterEntries = [
    { id: 1, local_date: date, amount_ml: 1000, logged_at: `${date}T09:00:00.000Z` },
    { id: 2, local_date: date, amount_ml: 900, logged_at: `${date}T11:00:00.000Z` }
  ];
  const { accessToken } = await login(db);
  const response = await worker.fetch(authorized(`/api/health-reports?from=${utcDateOffset(-3)}&to=${utcDateOffset(0)}`, accessToken), env(db));
  assert.equal(response.status, 200);
  const report = await response.json() as any;
  assert.equal(report.water.totalMl, 1900);
  assert.equal(report.water.daysGoalReached, 1);
  assert.equal(report.water.clinicianLimit, true);
  assert.deepEqual(report.water.daily, [{ date, amountMl: 1900, goalPercentage: 105.6 }]);
  assert.equal(report.water.entries.length, 2);
  assert.ok(db.calls.some(([sql, values]) => sql.includes("FROM water_intake_entries WHERE user_id=?") && values[0] === patient.id));
});

test("archived dose outcomes remain in History, weekly adherence, and stats once a medicine is removed", async () => {
  class ArchivedDb extends RouteDbAdapter {
    override async query(sql: string, values: unknown[] = []): Promise<any> {
      if (sql.includes("FROM streak_dose_history h LEFT JOIN dose_occurrences")) {
        assert.match(sql, /NOT EXISTS \(SELECT 1 FROM intake_logs live/);
      }
      if (sql.includes("FROM intake_logs l JOIN medications m ON m.id=l.medication_id WHERE l.marker_user_id=?")) return [[], undefined];
      if (sql.includes("SUM(status='TAKEN') AS taken") && sql.includes("GROUP BY day_str")) return [[], undefined];
      if (sql.includes("COUNT(*) AS total") && sql.includes("FROM intake_logs WHERE marker_user_id=?")) return [[{ total: 0, taken: 0, missed: 0, skipped: 0 }], undefined];
      if (sql.includes("SELECT m.name, COUNT(*) AS count FROM intake_logs")) return [[], undefined];
      return super.query(sql, values);
    }
  }
  const db = new ArchivedDb();
  const date = utcDateOffset(-2);
  db.pendingCount = 0;
  db.missedWindows = { missedToday: 0, missedThisWeek: 0, missedThisMonth: 0 };
  db.reportArchiveRows = [
    { id: 1, medicationId: 99, medicineName: "Removed med", dosage: "1", date, time: "09:00", status: "MISSED", archivedAt: "2026-01-01" },
    { id: 2, medicationId: 99, medicineName: "Removed med", dosage: "1", date, time: "09:00", status: "TAKEN", archivedAt: "2026-01-02" },
    { id: 3, medicationId: 100, medicineName: "Removed before dose", dosage: "1", date, time: "21:00", status: "PENDING", archivedAt: "2026-01-02" }
  ];
  const { accessToken } = await login(db);
  const get = (path: string) => worker.fetch(authorized(path, accessToken), env(db));
  const history = await get("/api/logs/history/1?page=0&size=100");
  assert.equal(history.status, 200);
  const historyRows = await history.json() as any[];
  assert.equal(historyRows.length, 1, "two archived versions of one dose are deduplicated");
  assert.equal(historyRows[0].status, "TAKEN");
  const summary = await get("/api/logs/summary/1?days=7");
  assert.equal(summary.status, 200);
  const daily = await summary.json() as any[];
  assert.equal(daily.find(row => row.date === date)?.taken, 1);
  const stats = await get("/api/logs/adherence/stats/1?days=7");
  assert.equal(stats.status, 200);
  const totals = await stats.json() as any;
  assert.equal(totals.takenDoses, 1);
  assert.equal(totals.totalDoses, 1);
});

test("patient caregiver invitation requires explicit consent and binds ownership to the authenticated patient", async () => {
  class InvitationAdapter extends RouteDbAdapter {
    insertedValues?: unknown[];
    async query(statement: string, values: unknown[] = []) {
      if (statement.includes("SELECT COUNT(*) AS n FROM caregiver_invitations")) return [[{ n: 0 }], undefined];
      if (statement.includes("SELECT id FROM caregiver_invitations")) return [[], undefined];
      if (statement.startsWith("INSERT INTO caregiver_invitations")) { this.insertedValues = values; return [{ insertId: 55 }, undefined]; }
      return super.query(statement, values);
    }
  }
  const db = new InvitationAdapter();
  const { accessToken } = await login(db);
  const endpoint = "https://dosebuddy.test/api/caregiver/invitations";
  const denied = await worker.fetch(authorized(endpoint.replace("https://dosebuddy.test", ""), accessToken, "POST", {
    email: caregiver.email, permissions: { viewMedicationSchedule: true }, consentGiven: false
  }), env(db));
  assert.equal(denied.status, 400);
  assert.equal(db.insertedValues, undefined);
  const created = await worker.fetch(authorized("/api/caregiver/invitations", accessToken, "POST", {
    email: caregiver.email, permissions: { viewMedicationSchedule: true, missedDoseAlerts: true }, consentGiven: true
  }), env(db));
  assert.equal(created.status, 201);
  assert.deepEqual(await created.json(), { invitationId: 55, email: caregiver.email, status: "PENDING", expiresInDays: 7 });
  assert.equal(db.insertedValues?.[0], patient.id, "patient ownership comes from the authenticated token");
  assert.equal(db.insertedValues?.[2], true);
  assert.equal(db.insertedValues?.[4], false, "symptom sharing defaults off");
  assert.equal(db.insertedValues?.[5], false, "water sharing defaults off");
  assert.equal(db.insertedValues?.[6], true);
});

test("caregiver backend reports a missing migration as an unavailable prerequisite, not a UI success", async () => {
  class MissingCaregiverSchemaAdapter extends RouteDbAdapter {
    async query(statement: string, values: unknown[] = []): Promise<any> {
      if (statement.includes("FROM caregiver_relationships r JOIN users")) {
        throw Object.assign(new Error("Table 'dosebuddy_test.caregiver_relationships' doesn't exist"), { code: "ER_NO_SUCH_TABLE", errno: 1146 });
      }
      return super.query(statement, values);
    }
  }
  const db = new MissingCaregiverSchemaAdapter();
  const { accessToken } = await login(db);
  const response = await worker.fetch(authorized("/api/caregiver/relationships", accessToken), env(db));
  assert.equal(response.status, 503);
  assert.match((await response.json() as any).message, /caregiver support database migration is required/i);
});

test("caregiver invitation, acceptance, permission update, patient listing, and revoke use authenticated identities", async () => {
  class CaregiverLifecycleAdapter extends RouteDbAdapter {
    invitation: any = null;
    relationship: any = null;
    async query(statement: string, values: unknown[] = []): Promise<any> {
      if (statement.includes("SELECT COUNT(*) AS n FROM caregiver_invitations")) return [[{ n: 0 }], undefined];
      if (statement.includes("SELECT id FROM caregiver_invitations WHERE patient_id")) return [[], undefined];
      if (statement.startsWith("INSERT INTO caregiver_invitations")) {
        this.invitation = { id: 55, patient_id: patient.id, caregiver_email: caregiver.email, status: "PENDING", can_view_medication_schedule: 1, can_view_adherence_history: 0, receive_missed_dose_alerts: 0, receive_chatbot_alerts: 0, patient_consent_at: "2026-12-06 10:00:00", chatbot_consent_at: null };
        assert.equal(values[0], patient.id);
        return [{ insertId: 55, affectedRows: 1 }, undefined];
      }
      if (statement.includes("SELECT * FROM caregiver_invitations")) return [this.invitation?.status === "PENDING" && values[1] === caregiver.email ? [this.invitation] : [], undefined];
      if (statement.startsWith("UPDATE caregiver_invitations SET status='ACCEPTED'")) { this.invitation.status = "ACCEPTED"; return [{ affectedRows: 1 }, undefined]; }
      if (statement.startsWith("INSERT INTO caregiver_relationships")) {
        this.relationship = { id: 73, patient_id: Number(values[0]), caregiver_user_id: caregiver.id, status: "ACTIVE", can_view_medication_schedule: Number(values[2]), can_view_adherence_history: Number(values[3]), receive_missed_dose_alerts: Number(values[4]), receive_chatbot_alerts: Number(values[5]) };
        return [{ affectedRows: 1 }, undefined];
      }
      if (statement.includes("FROM caregiver_relationships r JOIN users u ON u.id=r.caregiver_user_id") && statement.includes("WHERE r.patient_id=?")) {
        return [this.relationship ? [{ relationshipId: this.relationship.id, caregiverName: caregiver.name, caregiverEmail: caregiver.email, status: this.relationship.status, viewMedicationSchedule: this.relationship.can_view_medication_schedule, viewAdherenceHistory: this.relationship.can_view_adherence_history, missedDoseAlerts: this.relationship.receive_missed_dose_alerts, patientApprovedChatAlerts: this.relationship.receive_chatbot_alerts }] : [], undefined];
      }
      if (statement.includes("SELECT id AS invitationId,caregiver_email")) return [this.invitation ? [{ invitationId: this.invitation.id, caregiverEmail: this.invitation.caregiver_email, status: this.invitation.status }] : [], undefined];
      if (statement.includes("FROM caregiver_invitations i JOIN users u")) return [this.invitation?.status === "PENDING" ? [{ invitationId: this.invitation.id, patientName: patient.name, viewMedicationSchedule: true, viewAdherenceHistory: false, missedDoseAlerts: false, patientApprovedChatAlerts: false }] : [], undefined];
      if (statement.includes("FROM caregiver_relationships r JOIN users u ON u.id=r.patient_id") && statement.includes("WHERE r.caregiver_user_id=?")) return [this.relationship?.status === "ACTIVE" ? [{ relationshipId: this.relationship.id, patientId: patient.id, patientName: patient.name, viewMedicationSchedule: true, viewAdherenceHistory: false, missedDoseAlerts: false, patientApprovedChatAlerts: false }] : [], undefined];
      if (statement.startsWith("UPDATE caregiver_relationships SET can_view_medication_schedule=")) { this.relationship.can_view_medication_schedule = Number(values[0]); this.relationship.can_view_adherence_history = Number(values[1]); return [{ affectedRows: 1 }, undefined]; }
      if (statement.startsWith("UPDATE caregiver_relationships SET status='REVOKED'")) { this.relationship.status = "REVOKED"; return [{ affectedRows: 1 }, undefined]; }
      return super.query(statement, values);
    }
  }
  const db = new CaregiverLifecycleAdapter();
  const patientSession = await login(db);
  const invite = await worker.fetch(authorized("/api/caregiver/invitations", patientSession.accessToken, "POST", {
    email: caregiver.email, permissions: { viewMedicationSchedule: true }, consentGiven: true
  }), env(db));
  assert.equal(invite.status, 201);
  const caregiverSession = await login(db, caregiver.email);
  const pending = await worker.fetch(authorized("/api/caregiver/invitations", caregiverSession.accessToken), env(db));
  assert.equal((await pending.json() as any[]).length, 1);
  const accepted = await worker.fetch(authorized("/api/caregiver/invitations/55/accept", caregiverSession.accessToken, "POST"), env(db));
  assert.equal(accepted.status, 200);
  assert.equal((await accepted.json() as any).patientId, patient.id);
  const patients = await worker.fetch(authorized("/api/caregiver/patients", caregiverSession.accessToken), env(db));
  assert.equal((await patients.json() as any[])[0].patientId, patient.id);
  const listed = await worker.fetch(authorized("/api/caregiver/relationships", patientSession.accessToken), env(db));
  assert.equal((await listed.json() as any).relationships[0].caregiverEmail, caregiver.email);
  const patched = await worker.fetch(authorized("/api/caregiver/relationships/73", patientSession.accessToken, "PATCH", {
    permissions: { viewAdherenceHistory: true }, consentGiven: true
  }), env(db));
  assert.equal(patched.status, 200);
  assert.equal(db.relationship.can_view_adherence_history, 1);
  const revoked = await worker.fetch(authorized("/api/caregiver/relationships/73", patientSession.accessToken, "DELETE"), env(db));
  assert.equal(revoked.status, 200);
  const empty = await worker.fetch(authorized("/api/caregiver/patients", caregiverSession.accessToken), env(db));
  assert.deepEqual(await empty.json(), []);
});

test("caregiver symptom and water reads require their own active patient grants", async () => {
  class SharedHealthAdapter extends RouteDbAdapter {
    active = false;
    symptoms = false;
    water = false;
    async query(statement: string, values: unknown[] = []): Promise<any> {
      if (statement.includes("FROM users WHERE id=?") && Number(values[0]) === 999) return [[], undefined];
      if (statement.includes("FROM caregiver_relationships WHERE caregiver_user_id=")) {
        const permitted = statement.includes("can_view_symptoms=1") ? this.symptoms : this.water;
        return [this.active && permitted && Number(values[0]) === caregiver.id && Number(values[1]) === patient.id ? [{ id: 73 }] : [], undefined];
      }
      if (statement.startsWith("SELECT * FROM water_intake_preferences")) return [[{ daily_goal_ml: 1800 }], undefined];
      if (statement.startsWith("SELECT COALESCE(SUM(amount_ml),0) AS totalMl")) return [[{ totalMl: 250 }], undefined];
      if (statement.includes("FROM water_intake_entries WHERE user_id=? AND local_date BETWEEN")) return [[{ localDate: utcDateOffset(0), totalMl: 250 }], undefined];
      if (statement.includes("FROM symptom_entries se") && statement.includes("LIMIT 30")) return [[{
        id: 44, symptom: "Synthetic headache", severity: 2, onsetAt: "2026-01-01T10:00:00.000Z", notes: "test only"
      }], undefined];
      return super.query(statement, values);
    }
  }
  const db = new SharedHealthAdapter();
  const session = await login(db, caregiver.email);
  const get = (section: string, id = patient.id) => worker.fetch(authorized(`/api/caregiver/patients/${id}/${section}`, session.accessToken), env(db));
  assert.equal((await get("symptoms")).status, 403);
  assert.equal((await get("water")).status, 403);
  db.active = true;
  db.symptoms = true;
  assert.equal((await get("water")).status, 403, "symptom consent does not expose water");
  const symptoms = await get("symptoms");
  assert.equal(symptoms.status, 200);
  assert.equal((await symptoms.json() as any).records[0].symptom, "Synthetic headache");
  db.water = true;
  const water = await get("water");
  assert.equal(water.status, 200);
  assert.equal((await water.json() as any).totalMl, 250);
  assert.equal((await get("symptoms", 999)).status, 404);
  db.active = false;
  assert.equal((await get("symptoms")).status, 403, "revocation blocks symptoms");
  assert.equal((await get("water")).status, 403, "revocation blocks water");
});

test("hospital route returns map-ready OpenStreetMap results when Google Places is not configured", async () => {
  const db = new RouteDbAdapter();
  const { accessToken } = await login(db);
  const originalFetch = globalThis.fetch;
  let requestUrl = "";
  globalThis.fetch = async (input: any) => {
    requestUrl = String(input);
    return new Response(JSON.stringify({ elements: [{ type: "node", id: 71, lat: 13.1, lon: 80.3, tags: { name: "Test Hospital" } }] }), { status: 200 });
  };
  try {
    const response = await worker.fetch(authorized("/api/locations/hospitals", accessToken, "POST", { query: "Chennai" }), env(db));
    assert.equal(response.status, 200);
    assert.equal(requestUrl, "https://overpass-api.de/api/interpreter");
    const data = await response.json() as any;
    assert.equal(data.provider, "openstreetmap");
    assert.equal(data.hospitals[0].name, "Test Hospital");
    assert.equal(data.hospitals[0].latitude, 13.1);
    assert.equal(data.hospitals[0].longitude, 80.3);
    const caregiverSession = await login(db, caregiver.email);
    const caregiverResponse = await worker.fetch(authorized("/api/locations/hospitals", caregiverSession.accessToken, "POST", { latitude: 13.08, longitude: 80.27 }), env(db));
    assert.equal(caregiverResponse.status, 200, "caregivers can use the general hospital finder too");
    const requested: string[] = [];
    globalThis.fetch = async input => {
      const url = String(input); requested.push(url);
      return url.includes("places.googleapis.com")
        ? new Response(JSON.stringify({ places: [] }), { status: 200 })
        : new Response(JSON.stringify({ elements: [{ type: "node", id: 72, lat: 13.11, lon: 80.31, tags: { name: "Fallback Hospital" } }] }), { status: 200 });
    };
    const fallback = await worker.fetch(authorized("/api/locations/hospitals", accessToken, "POST", { query: "Chennai" }), env(db, { GOOGLE_PLACES_API_KEY: "mock-only" }));
    assert.equal(fallback.status, 200);
    assert.equal((await fallback.json() as any).provider, "openstreetmap-fallback");
    assert.deepEqual(requested, ["https://places.googleapis.com/v1/places:searchText", "https://photon.komoot.io/api/?q=Chennai&limit=8&lang=en", "https://overpass-api.de/api/interpreter"]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("emergency coordinate lookup returns a first-page listing without serial provider pagination", async () => {
  const db = new RouteDbAdapter();
  const { accessToken } = await login(db);
  const originalFetch = globalThis.fetch;
  const requested: string[] = [];
  globalThis.fetch = async input => {
    const url = String(input); requested.push(url);
    return url.includes("places.googleapis.com")
      ? Response.json({ places: [{ id: "ChIJ1234567890", displayName: { text: "Urgent Hospital" }, location: { latitude: 13.1, longitude: 80.3 } }], nextPageToken: "more" })
      : Response.json({ elements: [] });
  };
  try {
    const response = await worker.fetch(authorized("/api/locations/hospitals?urgent=1", accessToken, "POST", { latitude: 13.08, longitude: 80.27 }), env(db, { GOOGLE_PLACES_API_KEY: "mock-only" }));
    assert.equal(response.status, 200);
    const data = await response.json() as any;
    assert.equal(data.hospitals[0].name, "Urgent Hospital");
    assert.equal(data.provider, "google-places");
    assert.equal(requested.filter(url => url.includes("places.googleapis.com")).length, 1);
  } finally { globalThis.fetch = originalFetch; }
});

test("emergency hospital lookup uses existing map fallback when Google fails", async () => {
  const db = new RouteDbAdapter();
  const { accessToken } = await login(db);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async input => String(input).includes("places.googleapis.com")
    ? new Response("", { status: 503 })
    : Response.json({ elements: [{ type: "node", id: 73, lat: 13.1, lon: 80.3, tags: { name: "Fallback Hospital" } }] });
  try {
    const response = await worker.fetch(authorized("/api/locations/hospitals?urgent=1", accessToken, "POST", { latitude: 13.08, longitude: 80.27 }), env(db, { GOOGLE_PLACES_API_KEY: "mock-only" }));
    assert.equal(response.status, 200);
    const data = await response.json() as any;
    assert.equal(data.provider, "openstreetmap");
    assert.equal(data.hospitals[0].name, "Fallback Hospital");
  } finally { globalThis.fetch = originalFetch; }
});

test("hospital route geocodes a manually typed village and searches by the selected coordinates", async () => {
  const db = new RouteDbAdapter();
  const { accessToken } = await login(db);
  const originalFetch = globalThis.fetch;
  const requests: Array<{ url: string; body?: string }> = [];
  globalThis.fetch = async (input: any, init?: RequestInit) => {
    const url = String(input), body = String(init?.body || "");
    requests.push({ url, body });
    if (url.startsWith("https://photon.komoot.io/")) {
      return new Response(JSON.stringify({ features: [{ properties: { name: "Kothapalli", osm_key: "place", osm_value: "village", state: "Andhra Pradesh", country: "India" }, geometry: { coordinates: [79.4, 13.6] } }] }), { status: 200 });
    }
    return new Response(JSON.stringify({ elements: [{ type: "node", id: 812, lat: 13.6, lon: 79.4, tags: { name: "Kothapalli Primary Health Centre", amenity: "health_post" } }] }), { status: 200 });
  };
  try {
    const response = await worker.fetch(authorized("/api/locations/hospitals", accessToken, "POST", { query: "kothapalli" }), env(db));
    assert.equal(response.status, 200);
    const data = await response.json() as any;
    assert.equal(data.provider, "openstreetmap-geocoded");
    assert.equal(data.hospitals.length, 1, "same facility returned by coordinate and direct searches appears once");
    assert.equal(data.hospitals[0].facilityType, "Health post");
    assert.ok(requests[0].url.startsWith("https://photon.komoot.io/api/?q=kothapalli"));
    assert.match(decodeURIComponent(requests[1].body || ""), /around:10000,13\.6,79\.4/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("place suggestions endpoint is authenticated, validated, and returns settlement coordinates", async () => {
  const db = new RouteDbAdapter();
  const { accessToken } = await login(db);
  const originalFetch = globalThis.fetch;
  let requestUrl = "";
  globalThis.fetch = async input => {
    requestUrl = String(input);
    return new Response(JSON.stringify({ features: [{ properties: { name: "Kothapalli", osm_key: "place", osm_value: "village", state: "Andhra Pradesh" }, geometry: { coordinates: [79.4, 13.6] } }] }), { status: 200 });
  };
  try {
    const invalid = await worker.fetch(authorized("/api/locations/suggestions", accessToken, "POST", { query: "ab" }), env(db));
    assert.equal(invalid.status, 400);
    const response = await worker.fetch(authorized("/api/locations/suggestions", accessToken, "POST", { query: "kothapalli" }), env(db));
    assert.equal(response.status, 200);
    assert.ok(requestUrl.startsWith("https://photon.komoot.io/api/"));
    assert.deepEqual((await response.json() as any).suggestions[0], { label: "Kothapalli, Andhra Pradesh", latitude: 13.6, longitude: 79.4, placeType: "village" });
    const unauthenticated = await worker.fetch(new Request("https://dosebuddy.test/api/locations/suggestions", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ query: "village" }) }), env(db));
    assert.equal(unauthenticated.status, 401);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Google place selection resolves coordinates before hospital discovery", async () => {
  const db = new RouteDbAdapter();
  const { accessToken } = await login(db);
  const originalFetch = globalThis.fetch;
  const seen: string[] = [];
  globalThis.fetch = async (input: any, init?: RequestInit) => {
    const url = String(input); seen.push(url);
    if (url.endsWith("/ChIJ1234567890")) return Response.json({ formattedAddress: "SRM University, Chennai", location: { latitude: 12.82, longitude: 80.04 } });
    if (url.endsWith("places:searchText")) {
      assert.deepEqual((JSON.parse(String(init?.body)) as any).locationBias.circle.center, { latitude: 12.82, longitude: 80.04 });
      return Response.json({ places: [{ id: "ChIJ0987654321", displayName: { text: "Test Hospital" }, formattedAddress: "Test Road", location: { latitude: 12.83, longitude: 80.05 } }] });
    }
    throw new Error("Unexpected provider URL");
  };
  try {
    const response = await worker.fetch(authorized("/api/locations/hospitals", accessToken, "POST", { placeId: "ChIJ1234567890" }), env(db, { GOOGLE_PLACES_API_KEY: "mock-only" }));
    assert.equal(response.status, 200);
    const body = await response.json() as any;
    assert.equal(body.searchLocation.label, "SRM University, Chennai");
    assert.equal(body.hospitals[0].name, "Test Hospital");
    assert.equal(body.hospitals[0].distanceKm, 1.6);
    assert.equal(seen.length, 2);
    const noKey = await worker.fetch(authorized("/api/locations/hospitals", accessToken, "POST", { placeId: "ChIJ1234567890" }), env(db));
    assert.equal(noKey.status, 503);
    assert.equal((await noKey.json() as any).code, "PLACES_NOT_CONFIGURED");
  } finally { globalThis.fetch = originalFetch; }
});

test("place provider outage gives a safe 502 without leaking provider details", async () => {
  const db = new RouteDbAdapter();
  const { accessToken } = await login(db);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error("private provider detail"); };
  try {
    const response = await worker.fetch(authorized("/api/locations/suggestions", accessToken, "POST", { query: "Chittoor" }), env(db));
    assert.equal(response.status, 502);
    const body = await response.json() as any;
    assert.equal(body.code, "PLACES_PROVIDER_UNAVAILABLE");
    assert.doesNotMatch(JSON.stringify(body), /private provider detail/);
  } finally { globalThis.fetch = originalFetch; }
});

test("health endpoint tolerates a legacy schema missing the delivery-attempts table", async () => {
  const db = new HealthAdapter();
  db.missingLedgerTable = true;
  const { accessToken } = await login(db);
  const response = await worker.fetch(authorized("/api/notifications/health/1", accessToken), env(db));
  assert.equal(response.status, 200);
  const body = await response.json() as any;
  assert.equal(body.lastDispatch, null);
  assert.equal(body.lastTest, null);
  assert.deepEqual(body.recentFailures, []);
});

// ── /api/push/test rate limit ─────────────────────────────────────────────────

class RateLimitAdapter extends RouteDbAdapter {
  presses = 0;              // distinct event_id count reported by the rate-count query
  ledgerWrites = 0;
  subs: any[];
  constructor(subs: any[]) { super(); this.subs = subs; }
  async query(statement: string, values: unknown[] = []): Promise<any> {
    if (statement.includes("SELECT id,endpoint,subscription_data FROM push_subscriptions")) {
      this.calls.push([statement, values]);
      return [statement.includes("AND endpoint=?")
        ? this.subs.filter(sub => sub.endpoint === values[1]) : this.subs, undefined];
    }
    if (statement.includes("COUNT(DISTINCT event_id)")) {
      return [[{ c: this.presses }], undefined];
    }
    if (statement.startsWith("INSERT INTO push_delivery_attempts")) {
      this.ledgerWrites++;
      return [{ insertId: 1, affectedRows: 1 }, undefined];
    }
    return super.query(statement, values);
  }
}

test("a device-scoped push test sends only to its authenticated subscription", async () => {
  const fixture = await webPushFixture();
  const secondEndpoint = fixture.subscription.endpoint + "?device=2";
  const db = new RateLimitAdapter([
    { id: 23, endpoint: fixture.subscription.endpoint, subscription_data: JSON.stringify(fixture.subscription) },
    { id: 24, endpoint: secondEndpoint, subscription_data: JSON.stringify({ ...fixture.subscription, endpoint: secondEndpoint }) },
    { id: 25, endpoint: secondEndpoint, subscription_data: JSON.stringify({ ...fixture.subscription, endpoint: secondEndpoint }) }
  ]);
  const { accessToken } = await login(db);
  const originalFetch = globalThis.fetch;
  let providerCalls = 0;
  globalThis.fetch = async () => { providerCalls++; return new Response(null, { status: 201 }); };
  try {
    const response = await worker.fetch(authorized("/api/push/test", accessToken, "POST", { endpoint: secondEndpoint }), env(db, fixture.env));
    assert.equal(response.status, 200);
    assert.equal((await response.json() as any).attemptCount, 1);
    assert.equal(providerCalls, 1);
    assert.ok(db.calls.some(([sql, values]) => sql.includes("AND endpoint=?") && values[1] === secondEndpoint));

    const otherAccountEndpoint = await worker.fetch(authorized("/api/push/test", accessToken, "POST", { endpoint: "https://push.example/other-account" }), env(db, fixture.env));
    assert.equal(otherAccountEndpoint.status, 409);
    assert.equal(providerCalls, 1, "an endpoint outside this account must not receive a test");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("push test allows 3 presses then rejects the 4th with RATE_LIMITED and no ledger row", async () => {
  const fixture = await webPushFixture();
  const db = new RateLimitAdapter([{ id: 23, endpoint: fixture.subscription.endpoint, subscription_data: JSON.stringify(fixture.subscription) }]);
  const { accessToken } = await login(db);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(null, { status: 201 });
  try {
    // Presses 1-3: the in-window distinct count seen is 0,1,2 — all < 3.
    for (let seen = 0; seen < 3; seen++) {
      db.presses = seen;
      const ok = await worker.fetch(authorized("/api/push/test", accessToken, "POST"), env(db, fixture.env));
      assert.equal(ok.status, 200);
    }
    assert.equal(db.ledgerWrites, 3);
    // 4th press: distinct count is now 3 -> 429, no send, no ledger row.
    db.presses = 3;
    const limited = await worker.fetch(authorized("/api/push/test", accessToken, "POST"), env(db, fixture.env));
    assert.equal(limited.status, 429);
    assert.equal((await limited.json() as any).code, "RATE_LIMITED");
    assert.equal(db.ledgerWrites, 3, "a rejected press must not write a ledger row");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("push test fans out to three devices and rate limit counts presses not ledger rows", async () => {
  const fixture = await webPushFixture();
  const db = new RateLimitAdapter([
    { id: 23, endpoint: fixture.subscription.endpoint, subscription_data: JSON.stringify(fixture.subscription) },
    { id: 24, endpoint: fixture.subscription.endpoint + "?device=2", subscription_data: JSON.stringify({ ...fixture.subscription, endpoint: fixture.subscription.endpoint + "?device=2" }) },
    { id: 25, endpoint: fixture.subscription.endpoint + "?device=3", subscription_data: JSON.stringify({ ...fixture.subscription, endpoint: fixture.subscription.endpoint + "?device=3" }) }
  ]);
  const { accessToken } = await login(db);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(null, { status: 201 });
  try {
    // Each press writes >=2 ledger rows sharing one event_id, but presses==distinct count.
    for (let seen = 0; seen < 3; seen++) {
      db.presses = seen;
      const ok = await worker.fetch(authorized("/api/push/test", accessToken, "POST"), env(db, fixture.env));
      assert.equal(ok.status, 200);
    }
    assert.equal(db.ledgerWrites, 9, "three active subs means three rows per allowed press");
    db.presses = 3;
    const limited = await worker.fetch(authorized("/api/push/test", accessToken, "POST"), env(db, fixture.env));
    assert.equal(limited.status, 429);
    assert.equal((await limited.json() as any).code, "RATE_LIMITED");
    assert.equal(db.ledgerWrites, 9);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

// ── explainFailure pure mapping (§4.2) ────────────────────────────────────────

test("explainFailure maps every §4.2 pair and falls back without leaking raw codes", async () => {
  const explainFailure = (worker as any).explainFailure as (o: string | null, c: string | null) => string;
  const cases: Array<[string | null, string | null, string]> = [
    ["RETRY", "provider", "The push service was busy; DoseBuddy will try again shortly."],
    ["RETRY", "provider-retryable", "The push service was busy; DoseBuddy will try again shortly."],
    ["RETRY", "pre-dispatch", "DoseBuddy couldn't start sending the last reminder and will try again."],
    ["RETRY", "push-preparation-failed", "DoseBuddy had trouble preparing the last reminder and will try again."],
    ["RETRY", "lease-expired-before-dispatch", "A reminder attempt timed out before sending; DoseBuddy will try again."],
    ["EXPIRED", "expired-subscription", "This device's reminder registration expired. Re-enable reminders on this device."],
    ["EXPIRED", null, "This device's reminder registration expired. Re-enable reminders on this device."],
    ["FAILED", "provider", "The push service rejected the last reminder. Try a test notification."],
    ["FAILED", "provider-rejected", "The push service rejected the last reminder. Try a test notification."],
    ["FAILED", "push-preparation-failed", "DoseBuddy repeatedly failed to prepare the last reminder."],
    ["UNCERTAIN", "dispatch-uncertain", "A reminder was sent but delivery couldn't be confirmed."],
    ["UNCERTAIN", "lease-expired-after-dispatch", "A reminder may have been sent; delivery couldn't be confirmed."]
  ];
  const fallback = "A recent reminder had a problem DoseBuddy is still checking on.";
  for (const [outcome, category, expected] of cases) {
    assert.equal(explainFailure(outcome, category), expected);
  }
  // Unmapped pairs and nulls resolve to the fallback, never an empty string or raw code.
  for (const [outcome, category] of [["RETRY", "mystery-code"], ["SENT", null], [null, null], ["WEIRD", "500"]] as Array<[string | null, string | null]>) {
    assert.equal(explainFailure(outcome, category), fallback);
  }
  // No raw status/code text leaks for an unmapped numeric category.
  assert.equal(explainFailure("FAILED", "503").includes("503"), false);
});

// -- Prescription upload regression tests (FEAT-002) --------------------------
// These tests guard against the 15s frontend timeout regression: the Worker must
// respond with a structured result before the frontend's 60s authFetch timeout.
const GEMINI_MOCK_RESPONSE = {
  candidates: [{
    content: {
      parts: [{
        text: JSON.stringify({
          medicines: [{
            name: "TestMed",
            dosage: "10mg",
            form: "Tablet",
            morning: true,
            afternoon: false,
            evening: false,
            night: false,
            strength: "10mg",
            startDate: "",
            durationDays: 30,
            foodInstruction: "After meal",
            confidence: 0.95
          }]
        })
      }]
    }
  }]
};

test("prescription upload with JSON image body returns extraction shape", async () => {
  const db = new RouteDbAdapter();
  const { accessToken } = await login(db);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input: any, _init?: any) => {
    const url = String(typeof input === "string" ? input : input.url ?? input);
    if (url.includes("generativelanguage.googleapis.com")) {
      return new Response(JSON.stringify(GEMINI_MOCK_RESPONSE), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    }
    return new Response(null, { status: 200 });
  };
  try {
    const response = await worker.fetch(
      authorized("/api/prescription/upload", accessToken, "POST", {
        images: [{ image: "dGVzdA==", mimeType: "image/jpeg", fileName: "test.jpg" }],
        userId: 1
      }),
      env(db, { GEMINI_API_KEY: "test-key" })
    );
    assert.equal(response.status, 200);
    const body = await response.json() as any;
    assert.ok(Array.isArray(body.medicines), "medicines should be an array");
    assert.ok(body.medicines.length > 0, "medicines array should be non-empty");
    assert.ok(typeof body.medicines[0].name === "string" && body.medicines[0].name.length > 0, "first medicine should have a non-empty name");
    assert.ok(typeof body.disclaimer === "string" && body.disclaimer.toLowerCase().includes("verify"), "disclaimer should contain 'verify'");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("prescription upload preserves an explicit two-month course and per-medicine start date", async () => {
  const db = new RouteDbAdapter();
  const { accessToken } = await login(db);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input: any) => {
    const url = String(typeof input === "string" ? input : input.url ?? input);
    if (!url.includes("generativelanguage.googleapis.com")) return new Response(null, { status: 200 });
    return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify({ documentIncomplete: true, medicines: [{
      name: "Synthetic medicine", dosage: "1 tablet", morning: true, duration: "2 months",
      startDate: "2026-12-01", foodInstruction: "Before Breakfast", confidence: 0.95,
      sourceText: "Before Breakfast for 2 months from 01/12/2026", sourcePage: 1
    }] }) }] } }] }), { status: 200 });
  };
  try {
    const response = await worker.fetch(authorized("/api/prescription/upload", accessToken, "POST", {
      images: [{ image: "dGVzdA==", mimeType: "image/jpeg", fileName: "synthetic.jpg" }]
    }), env(db, { GEMINI_API_KEY: "test-key" }));
    assert.equal(response.status, 200);
    const { medicines, documentIncomplete } = await response.json() as any;
    assert.equal(documentIncomplete, true);
    assert.equal(medicines[0].duration, "2 months");
    assert.equal(medicines[0].durationDays, null);
    assert.equal(medicines[0].startDate, "2026-12-01");
    assert.equal(medicines[0].endDate, "");
    assert.equal(medicines[0].needsVerification, true);
    assert.equal(medicines[0].foodInstruction, "Before Breakfast");
    assert.equal(medicines[0].sourcePage, 1);
    assert.match(medicines[0].sourceText, /2 months/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("prescription upload with multipart form data returns extraction shape", async () => {
  const db = new RouteDbAdapter();
  const { accessToken } = await login(db);
  const originalFetch = globalThis.fetch;
  let mediaParts = 0;
  globalThis.fetch = async (input: any, init?: any) => {
    const url = String(typeof input === "string" ? input : input.url ?? input);
    if (url.includes("generativelanguage.googleapis.com")) {
      mediaParts = JSON.parse(init.body).contents[0].parts.filter((part: any) => part.inlineData).length;
      return new Response(JSON.stringify(GEMINI_MOCK_RESPONSE), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    }
    return new Response(null, { status: 200 });
  };
  try {
    const fileBytes = new Uint8Array([0x25, 0x50, 0x44, 0x46]); // minimal PDF header bytes
    const formData = new FormData();
    formData.append("files", new File([fileBytes], "test.pdf", { type: "application/pdf" }));
    formData.append("file", new File([fileBytes], "test.pdf", { type: "application/pdf" }));
    const request = new Request("https://dosebuddy.test/api/prescription/upload", {
      method: "POST",
      headers: { authorization: `Bearer ${accessToken}` },
      body: formData
    });
    const response = await worker.fetch(request, env(db, { GEMINI_API_KEY: "test-key" }));
    assert.equal(response.status, 200);
    const body = await response.json() as any;
    assert.ok(Array.isArray(body.medicines), "medicines should be an array");
    assert.equal(mediaParts, 1, "the legacy file field must not duplicate the first document");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("multi-page prescription sends both pages together and retains source references", async () => {
  const db = new RouteDbAdapter();
  const { accessToken } = await login(db);
  const originalFetch = globalThis.fetch;
  let mediaParts = 0;
  globalThis.fetch = async (input: any, init?: any) => {
    if (!String(input).includes("generativelanguage.googleapis.com")) return new Response(null, { status: 200 });
    mediaParts = JSON.parse(init.body).contents[0].parts.filter((part: any) => part.inlineData).length;
    return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify({ medicines: [
      { name: "Synthetic A", dosage: "1", morning: true, sourceText: "A for two months", sourcePage: 1 },
      { name: "Synthetic B", dosage: "1", night: true, sourceText: "B from 2026-12-01", sourcePage: 2 }
    ] }) }] } }] }), { status: 200 });
  };
  try {
    const response = await worker.fetch(authorized("/api/prescription/upload", accessToken, "POST", {
      images: [{ image: "cGFnZTE=", mimeType: "image/jpeg" }, { image: "cGFnZTI=", mimeType: "image/jpeg" }]
    }), env(db, { GEMINI_API_KEY: "test-key" }));
    assert.equal(response.status, 200);
    const body = await response.json() as any;
    assert.equal(mediaParts, 2);
    assert.equal(body.medicines.length, 2);
    assert.deepEqual(body.medicines.map((medicine: any) => medicine.sourcePage), [1, 2]);
  } finally { globalThis.fetch = originalFetch; }
});

test("prescription upload with empty multipart form returns 400", async () => {
  const db = new RouteDbAdapter();
  const { accessToken } = await login(db);
  const formData = new FormData();
  formData.append("userId", "1");
  const request = new Request("https://dosebuddy.test/api/prescription/upload", {
    method: "POST",
    headers: { authorization: `Bearer ${accessToken}` },
    body: formData
  });
  const response = await worker.fetch(request, env(db));
  assert.equal(response.status, 400);
  const body = await response.json() as any;
  assert.equal(body.message, "No file uploaded");
});

test("prescription upload with unsupported content type returns 400", async () => {
  const db = new RouteDbAdapter();
  const { accessToken } = await login(db);
  const request = new Request("https://dosebuddy.test/api/prescription/upload", {
    method: "POST",
    headers: {
      authorization: `Bearer ${accessToken}`,
      "content-type": "text/plain"
    },
    body: "hello"
  });
  const response = await worker.fetch(request, env(db));
  assert.equal(response.status, 400);
  const body = await response.json() as any;
  assert.equal(body.message, "Unsupported content type");
});

test("ai chat returns a successful response", async () => {
  const db = new RouteDbAdapter();
  const e = env(db, { GEMINI_API_KEY: "test-key" });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input: any, _init?: any) => {
    const url = String(typeof input === "string" ? input : input.url ?? input);
    if (url.includes("generativelanguage.googleapis.com")) {
      return new Response(
        JSON.stringify({ candidates: [{ content: { parts: [{ text: "Hello from the assistant" }] } }] }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }
    return new Response(JSON.stringify({}), { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    const { accessToken } = await login(db);
    const response = await worker.fetch(
      authorized("/api/ai/chat", accessToken, "POST", { message: "hello", conversationId: "t1", conversationState: {} }),
      e
    );
    assert.equal(response.status, 200);
    const payload = await response.json() as any;
    assert.equal(payload.success, true);
    assert.ok(typeof payload.message === "string" && payload.message.length > 0, "message should be a non-empty string");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("ai chat rejects a request with no auth token", async () => {
  const db = new RouteDbAdapter();
  const request = new Request("https://dosebuddy.test/api/ai/chat", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ message: "hi" })
  });
  const response = await worker.fetch(request, env(db, {}));
  assert.equal(response.status, 401);
  const body = await response.json() as any;
  assert.ok(
    body.message === "Unauthorized" || body.error === "Unauthorized" || /unauthorized/i.test(JSON.stringify(body)),
    `expected an Unauthorized body, got: ${JSON.stringify(body)}`
  );
});

test("ai chat surfaces a recoverable error when all providers fail", async () => {
  const db = new RouteDbAdapter();
  const e = env(db, { GEMINI_API_KEY: "provider-secret-sentinel", GROQ_API_KEY: "provider-secret-sentinel" });
  const originalFetch = globalThis.fetch;
  const originalError = console.error;
  const originalWarn = console.warn;
  const logged: string[] = [];
  console.error = (...values: unknown[]) => logged.push(values.map(String).join(" "));
  console.warn = (...values: unknown[]) => logged.push(values.map(String).join(" "));
  globalThis.fetch = async (_input: any, _init?: any) => {
    return new Response("private-health-response-sentinel", { status: 500 });
  };
  try {
    const { accessToken } = await login(db);
    const response = await worker.fetch(
      authorized("/api/ai/chat", accessToken, "POST", { message: "hello", conversationId: "t3", conversationState: {} }),
      e
    );
    assert.equal(response.status, 200, "Worker should return 200 with a recoverable error, not propagate 500");
    const payload = await response.json() as any;
    assert.equal(payload.success, false, "success should be false when all providers fail");
    assert.ok(typeof payload.error === "string" && payload.error.length > 0, "error should be a non-empty string");
    assert.ok(!logged.join(" ").includes("private-health-response-sentinel"), "provider response bodies must not enter Worker logs");
    assert.ok(!logged.join(" ").includes("provider-secret-sentinel"), "provider credentials must not enter Worker logs");
  } finally {
    globalThis.fetch = originalFetch;
    console.error = originalError;
    console.warn = originalWarn;
  }
});

test("ai chat includes the authenticated user medication context in the provider prompt", async () => {
  const db = new RouteDbAdapter();
  // medication.name is "Current med" (from RouteDbAdapter.medication)
  const e = env(db, { GEMINI_API_KEY: "test-key" });
  const originalFetch = globalThis.fetch;
  let captured = "";
  globalThis.fetch = async (input: any, init?: any) => {
    const url = String(typeof input === "string" ? input : input.url ?? input);
    captured = String(init?.body ?? "");
    if (url.includes("generativelanguage.googleapis.com")) {
      return new Response(
        JSON.stringify({ candidates: [{ content: { parts: [{ text: "ok" }] } }] }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }
    return new Response(JSON.stringify({}), { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    const { accessToken } = await login(db);
    // "interact" + "medicines" → INTERACTION intent, which always includes
    // "Current medications: <name> <dosage>" in the prompt sent to the provider.
    await worker.fetch(
      authorized("/api/ai/chat", accessToken, "POST", {
        message: "Can these medicines interact with each other?",
        conversationId: "t4",
        conversationState: {}
      }),
      e
    );
    assert.ok(captured.includes("Current med"), `Expected provider prompt to include 'Current med', got: ${captured.slice(0, 200)}`);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("ai chat personal-phrase MEDICINE_INFO returns QUESTION/MEDICINE_SELECTION without calling AI provider", async () => {
  const db = new RouteDbAdapter();
  // RouteDbAdapter.medication.name is "Current med"; it is returned by the
  // JSON_ARRAYAGG query so userMedications will contain one entry.
  const e = env(db, { GEMINI_API_KEY: "test-key" });
  const originalFetch = globalThis.fetch;
  let providerCalled = false;
  globalThis.fetch = async (input: any, _init?: any) => {
    const url = String(typeof input === "string" ? input : input.url ?? input);
    if (url.includes("generativelanguage.googleapis.com") || url.includes("api.groq.com")) {
      providerCalled = true;
    }
    return new Response(JSON.stringify({}), { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    const { accessToken } = await login(db);
    const response = await worker.fetch(
      authorized("/api/ai/chat", accessToken, "POST", {
        message: "Tell me about one of my medicines",
        conversationId: "t5",
        conversationState: {}
      }),
      e
    );
    assert.equal(response.status, 200);
    const payload = await response.json() as any;
    assert.equal(payload.success, true, `expected success:true, got: ${JSON.stringify(payload)}`);
    assert.equal(payload.messageType, "QUESTION", `expected QUESTION, got messageType=${payload.messageType}`);
    assert.equal(payload.questionType, "MEDICINE_SELECTION", `expected MEDICINE_SELECTION, got questionType=${payload.questionType}`);
    assert.ok(Array.isArray(payload.questions) && payload.questions.length > 0, "expected non-empty questions array");
    const firstOption = payload.questions[0];
    assert.ok(firstOption.value === "Current med" || firstOption.text.includes("Current med"), `expected 'Current med' in first option, got: ${JSON.stringify(firstOption)}`);
    assert.equal(providerCalled, false, "AI provider should NOT be called for a personal-phrase MEDICINE_INFO request");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("mark dose as TAKEN updates a pending intake log with exact parameter binding", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-10-31T21:20:00Z") });
  class StrictExistingLogDb extends RouteDbAdapter {
    existingLog = { id: 42, marker_user_id: 1, medication_id: 7, date: "2026-10-31", time: "20:53:00", status: "PENDING" };
    updatedStatus: string | null = null;
    updatedValues: unknown[] | null = null;

    async query(statement: string, values: unknown[] = []): Promise<any> {
      // Validate that all prepared statements have matching ? placeholder count and values array length
      const expectedParams = (statement.match(/\?/g) || []).length;
      if (values.length !== expectedParams) {
        throw Object.assign(
          new Error(`Incorrect number of arguments for prepared statement (expected ${expectedParams}, got ${values.length})`),
          { code: "ER_WRONG_ARGUMENTS", errno: 1210 }
        );
      }

      if (statement.includes("FROM intake_logs WHERE marker_user_id=?") && statement.includes("FOR UPDATE")) {
        this.calls.push([statement, values]);
        return [[this.existingLog], undefined];
      }

      if (statement.startsWith("UPDATE intake_logs")) {
        this.calls.push([statement, values]);
        this.updatedValues = values;
        this.updatedStatus = String(values[3]); // row.status follows taken_time and missed_time
        return [{ affectedRows: 1 }, undefined];
      }

      if (statement.includes("FROM dose_occurrences WHERE medication_id=?")) {
        this.calls.push([statement, values]);
        return [[{ id: 101, state: "PENDING" }], undefined];
      }

      return super.query(statement, values);
    }
  }

  const db = new StrictExistingLogDb();
  const { accessToken } = await login(db);
  const resp = await worker.fetch(authorized("/api/logs/mark", accessToken, "POST", {
    medicationId: 7,
    date: "2026-10-31",
    time: "20:53",
    status: "TAKEN"
  }), env(db));

  assert.equal(resp.status, 200);
  const body = await resp.json() as any;
  assert.equal(body.success, true);
  assert.equal(body.logId, 42);
  assert.equal(db.updatedStatus, "TAKEN");
  assert.ok(db.calls.some(([sql]) => sql.startsWith("UPDATE intake_logs") && sql.includes("occurrence_id=?")));
});

test("dashboard occurrence ID lets Mark Taken validate ownership and current schedule in one locked read", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-10-31T21:20:00Z") });
  class FastOccurrenceDb extends RouteDbAdapter {
    async query(statement: string, values: unknown[] = []): Promise<any> {
      const expectedParams = (statement.match(/\?/g) || []).length;
      if (values.length !== expectedParams) throw new Error("prepared statement parameter mismatch");
      if (statement.includes("FROM dose_occurrences o") && statement.includes("JOIN medications m") && statement.includes("u.time_zone")) {
        this.calls.push([statement, values]);
        return [[{ ...this.medication, occurrence_id: 101, snooze_until: null, time_zone: "UTC" }], undefined];
      }
      if (statement.includes("FROM intake_logs WHERE marker_user_id=?") && statement.includes("FOR UPDATE")) {
        this.calls.push([statement, values]);
        return [[{ id: 42, status: "PENDING" }], undefined];
      }
      if (statement.startsWith("UPDATE intake_logs")) {
        this.calls.push([statement, values]);
        return [{ affectedRows: 1 }, undefined];
      }
      return super.query(statement, values);
    }
  }
  const db = new FastOccurrenceDb();
  const { accessToken } = await login(db);
  db.calls = [];
  const response = await worker.fetch(authorized("/api/logs/mark", accessToken, "POST", {
    medicationId: 7, occurrenceId: 101, date: "2026-10-31", time: "20:53", status: "TAKEN"
  }), env(db));
  assert.equal(response.status, 200);
  assert.equal((await response.json() as any).logId, 42);
  assert.equal(db.calls.filter(([sql]) => sql.includes("FROM dose_occurrences o") && sql.includes("JOIN medications m")).length, 1);
  assert.ok(db.calls.filter(([sql]) => sql.includes("FROM users WHERE id=?")).length <= 1,
    "the route performs no owner lookup beyond token authentication");
  assert.equal(db.calls.some(([sql]) => sql.includes("SELECT snooze_until FROM dose_occurrences")), false, "the locked read already returned Snooze state");
  assert.equal(db.calls.some(([sql]) => sql.startsWith("SELECT id FROM medications WHERE id=? FOR UPDATE")), false, "the existing occurrence avoids occurrence upsert probes");
});

test("mark dose as SKIPPED correctly updates an existing intake log without setting missed_time", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-10-31T21:20:00Z") });
  class StrictSkipDb extends RouteDbAdapter {
    existingLog = { id: 43, marker_user_id: 1, medication_id: 7, date: "2026-10-31", time: "20:53:00", status: "PENDING" };
    updatedValues: unknown[] | null = null;

    async query(statement: string, values: unknown[] = []): Promise<any> {
      const expectedParams = (statement.match(/\?/g) || []).length;
      if (values.length !== expectedParams) {
        throw Object.assign(
          new Error(`Incorrect number of arguments for prepared statement (expected ${expectedParams}, got ${values.length})`),
          { code: "ER_WRONG_ARGUMENTS", errno: 1210 }
        );
      }

      if (statement.includes("FROM intake_logs WHERE marker_user_id=?") && statement.includes("FOR UPDATE")) {
        this.calls.push([statement, values]);
        return [[this.existingLog], undefined];
      }

      if (statement.startsWith("UPDATE intake_logs")) {
        this.calls.push([statement, values]);
        this.updatedValues = values;
        return [{ affectedRows: 1 }, undefined];
      }

      return super.query(statement, values);
    }
  }

  const db = new StrictSkipDb();
  const { accessToken } = await login(db);
  const resp = await worker.fetch(authorized("/api/logs/mark", accessToken, "POST", {
    medicationId: 7,
    date: "2026-10-31",
    time: "20:53",
    status: "SKIPPED"
  }), env(db));

  assert.equal(resp.status, 200);
  const body = await resp.json() as any;
  assert.equal(body.success, true);
  assert.equal(body.logId, 43);
  assert.equal(db.calls.some(([sql]) => sql.includes("FROM medicine_tracking WHERE medication_id=?")), false);
});

test("mark dose updates legacy pending intake_logs when occurrence_id column is missing", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-10-31T21:20:00Z") });
  class MissingOccurrenceColumnDb extends RouteDbAdapter {
    existingLog = { id: 44, marker_user_id: 1, medication_id: 7, date: "2026-10-31", time: "20:53:00", status: "PENDING" };
    fallbackUpdateCalled = false;

    async query(statement: string, values: unknown[] = []): Promise<any> {
      const expectedParams = (statement.match(/\?/g) || []).length;
      if (values.length !== expectedParams) {
        throw Object.assign(
          new Error(`Incorrect number of arguments for prepared statement (expected ${expectedParams}, got ${values.length})`),
          { code: "ER_WRONG_ARGUMENTS", errno: 1210 }
        );
      }

      if (statement.includes("FROM intake_logs WHERE marker_user_id=?") && statement.includes("FOR UPDATE")) {
        this.calls.push([statement, values]);
        return [[this.existingLog], undefined];
      }

      if (statement.startsWith("UPDATE intake_logs") && statement.includes("occurrence_id=?")) {
        this.calls.push([statement, values]);
        throw Object.assign(new Error("Unknown column 'occurrence_id' in 'field list'"), { code: "ER_BAD_FIELD_ERROR", errno: 1054 });
      }

      if (statement.startsWith("UPDATE intake_logs") && !statement.includes("occurrence_id=?")) {
        this.calls.push([statement, values]);
        this.fallbackUpdateCalled = true;
        return [{ affectedRows: 1 }, undefined];
      }

      return super.query(statement, values);
    }
  }

  const db = new MissingOccurrenceColumnDb();
  const { accessToken } = await login(db);
  const resp = await worker.fetch(authorized("/api/logs/mark", accessToken, "POST", {
    medicationId: 7,
    date: "2026-10-31",
    time: "20:53",
    status: "TAKEN"
  }), env(db));

  assert.equal(resp.status, 200);
  const body = await resp.json() as any;
  assert.equal(body.success, true);
  assert.equal(body.logId, 44);
  assert.equal(db.fallbackUpdateCalled, true);
});

test("direct mark API enforces the individual one-hour deadline at the exact boundary", async (t) => {
  for (const [now, expected] of [
    ["2026-06-01T08:59:59Z", 409],
    ["2026-06-01T09:00:00Z", 200],
    ["2026-06-01T09:30:00Z", 200],
    ["2026-06-01T09:59:59Z", 200],
    ["2026-06-01T10:00:00Z", 409],
    ["2026-06-01T12:00:00Z", 409]
  ] as const) {
    await t.test(now, async (caseContext) => {
      caseContext.mock.timers.enable({ apis: ["Date"], now: new Date(now) });
      const db = new RouteDbAdapter();
      const { accessToken } = await login(db);
      const response = await worker.fetch(authorized("/api/logs/mark", accessToken, "POST", {
        medicationId: 7, date: "2026-06-01", time: "09:00", status: "TAKEN"
      }), env(db));
      assert.equal(response.status, expected);
      assert.equal(db.calls.some(([sql]) => sql.startsWith("INSERT INTO intake_logs")), expected === 200);
      if (expected === 409) assert.equal((await response.json() as any).code,
        now < "2026-06-01T09:00:00Z" ? "DOSE_NOT_DUE" : "DOSE_DEADLINE_PASSED");
    });
  }
});

test("a recorded MISSED dose rejects a direct TAKEN request without writing", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-06-01T09:30:00Z") });
  class MissedDb extends RouteDbAdapter {
    async query(statement: string, values: unknown[] = []): Promise<any> {
      if (statement.includes("FROM intake_logs WHERE marker_user_id=?") && statement.includes("FOR UPDATE")) {
        this.calls.push([statement, values]);
        return [[{ id: 12, status: "MISSED" }], undefined];
      }
      return super.query(statement, values);
    }
  }
  const db = new MissedDb();
  const { accessToken } = await login(db);
  const response = await worker.fetch(authorized("/api/logs/mark", accessToken, "POST", {
    medicationId: 7, date: "2026-06-01", time: "09:00", status: "TAKEN"
  }), env(db));
  assert.equal(response.status, 409);
  assert.equal(db.commits, 0);
  assert.equal(db.calls.some(([sql]) => sql.startsWith("UPDATE intake_logs") || sql.startsWith("INSERT INTO intake_logs")), false);
});

test("today read remains read-only for expired doses while leaving Cron and explicit reconciliation authoritative", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-06-01T10:00:00Z") });
  class TodayDb extends RouteDbAdapter {
    missed = false;
    logWritten = false;
    async query(statement: string, values: unknown[] = []): Promise<any> {
      if (statement.includes("SELECT m.id AS med_id") && statement.includes("FROM medications m JOIN medication_times")) {
        return [["09:00:00", "21:00:00"].map(time_of_day => ({ med_id: 7, med_name: "Current med", dosage: "5mg", time_of_day })), undefined];
      }
      if (statement.includes("FROM intake_logs WHERE marker_user_id=?") && statement.includes("FOR UPDATE")) {
        return [this.logWritten ? [{ id: 11, status: "MISSED" }] : [], undefined];
      }
      if (statement.startsWith("SELECT id, medication_id, DATE_FORMAT(date")) {
        return [this.logWritten ? [{ id: 11, medication_id: 7, date: "2026-06-01", time: "09:00", status: "MISSED" }] : [], undefined];
      }
      if (statement.includes("FROM dose_occurrences WHERE user_id=? AND local_date=?")) {
        return [this.missed ? [{ occurrence_id: 9, medication_id: 7, local_time: "09:00", state: "MISSED", snooze_until: null }] : [], undefined];
      }
      return super.query(statement, values);
    }
  }
  const db = new TodayDb();
  const { accessToken } = await login(db);
  const mutableWorker: any = worker;
  let sends = 0;
  mutableWorker.sendDoseNotification = async () => { sends++; };
  const request = () => worker.fetch(authorized("/api/logs/today/1?date=2026-06-01", accessToken), env(db));
  const first = await request();
  assert.equal(first.status, 200);
  assert.deepEqual((await first.json() as any[]).map(row => row.status), ["PENDING", "PENDING"]);
  assert.equal((await request()).status, 200);
  assert.equal(sends, 0, "a dashboard read must not run push delivery");
  assert.equal(db.commits, 0, "a dashboard read must not hold a per-dose transition transaction");
  assert.equal(db.calls.filter(([sql]) => sql.startsWith("INSERT INTO activities") && sql.includes("DOSE_MISSED")).length, 0);
});
