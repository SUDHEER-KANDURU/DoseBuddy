import test from "node:test";
import assert from "node:assert/strict";
import worker from "../cloudflare-worker/index.ts";
import { dueRefillReminders } from "../cloudflare-worker/medicine-stock.ts";

const patient = { id: 1, email: "patient@example.test", password_hash: "password123", name: "Patient", role: "PATIENT", time_zone: "UTC", accepted_terms: 1 };
const caregiver = { id: 2, email: "caregiver@example.test", password_hash: "password123", name: "Caregiver", role: "CAREGIVER", patient_email: patient.email, time_zone: "UTC", accepted_terms: 1 };

function noTableError(tableName: string) {
  return Object.assign(new Error(`Table 'dosebuddy_test.${tableName}' doesn't exist`), { code: "ER_NO_SUCH_TABLE", errno: 1146 });
}

class BaseDb {
  calls: Array<[string, unknown[]]> = [];
  actor: any = patient;
  commits = 0;
  rollbacks = 0;
  async query(statement: string, values: unknown[] = []): Promise<any> {
    this.calls.push([statement, values]);
    if (statement.includes("FROM users WHERE email=?")) return [[this.actor], undefined];
    if (statement.includes("FROM users WHERE id=?")) return [[this.actor], undefined];
    if (statement.includes("FROM medication_times WHERE medication_id IN")) return [[{ medication_id: 7, time_str: "09:00" }], undefined];
    return [{ affectedRows: 1, insertId: 1 }, undefined];
  }
  async beginTransaction() {}
  async commit() { this.commits++; }
  async rollback() { this.rollbacks++; }
  async end() {}
}

function env(db: BaseDb, additions: Record<string, unknown> = {}): any {
  return { ...additions, JWT_SECRET: "refill-test-secret", TEST_DB_FACTORY: async () => db };
}

async function login(db: BaseDb, email = patient.email) {
  const response = await worker.fetch(new Request("https://dosebuddy.test/api/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, password: "password123" })
  }), env(db));
  assert.equal(response.status, 200);
  return response.json() as Promise<any>;
}

function authorized(path: string, token: string, method = "GET") {
  return new Request(`https://dosebuddy.test${path}`, {
    method,
    headers: { authorization: `Bearer ${token}` }
  });
}

test("medicine_tracking table missing returns a documented 503, not fabricated empty reminders", async () => {
  class MissingTrackingDb extends BaseDb {
    override async query(sql: string, values: unknown[] = []): Promise<any> {
      if (sql.includes("FROM medicine_tracking t")) throw noTableError("medicine_tracking");
      return super.query(sql, values);
    }
  }
  const db = new MissingTrackingDb();
  const { accessToken } = await login(db);
  const response = await worker.fetch(authorized("/api/refill-reminders", accessToken), env(db));
  assert.equal(response.status, 503);
  assert.equal((await response.json() as any).code, "STOCK_SCHEMA_UNAVAILABLE");
});

test("medicine_refill_reminders table missing returns a documented 503", async () => {
  class MissingRemindersDb extends BaseDb {
    override async query(sql: string, values: unknown[] = []): Promise<any> {
      if (sql.includes("FROM medicine_tracking t") && sql.includes("JOIN medications")) {
        this.calls.push([sql, values]);
        // Return one tracking row to exercise further queries
        return [[{ medication_id: 7, user_id: 1, stock_enabled: 1, quantity: 5, unit: "TABLET",
          quantity_per_dose: 1, quantity_by_time: null, low_threshold: null, cycle: 1,
          course_end_text: new Date(Date.now() + 86400000).toISOString().slice(0, 10), name: "Test", dosage: "1 tablet", instructions: null,
          active: 1, schedule_start_text: "2026-12-01", schedule_end_text: "2027-12-31" }], undefined];
      }
      if (sql.includes("FROM medication_times WHERE medication_id=?")) return [[{ time_str: "09:00" }], undefined];
      if (sql.includes("FROM medicine_refill_reminders")) throw noTableError("medicine_refill_reminders");
      return super.query(sql, values);
    }
  }
  const db = new MissingRemindersDb();
  const { accessToken } = await login(db);
  const response = await worker.fetch(authorized("/api/refill-reminders", accessToken), env(db));
  assert.equal(response.status, 503);
  assert.equal((await response.json() as any).code, "STOCK_SCHEMA_UNAVAILABLE");
});

test("both tables present but no reminders due returns empty list", async () => {
  class NoRemindersDueDb extends BaseDb {
    override async query(sql: string, values: unknown[] = []): Promise<any> {
      if (sql.includes("FROM medicine_tracking t")) {
        this.calls.push([sql, values]);
        return [[], undefined]; // no tracked medicines
      }
      return super.query(sql, values);
    }
  }
  const db = new NoRemindersDueDb();
  const { accessToken } = await login(db);
  const response = await worker.fetch(authorized("/api/refill-reminders", accessToken), env(db));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { reminders: [] });
});

test("due reminder is returned with correct fields", async () => {
  const today = new Date().toISOString().slice(0, 10);
  // Set courseEnd = today+1 so dueDate=today-6 (past), which always qualifies regardless of clock time
  const target = new Date(Date.now() + 1 * 86_400_000).toISOString().slice(0, 10);
  const dueDate = today;
  class DueReminderDb extends BaseDb {
    private reminderInserted = false;
    override async query(sql: string, values: unknown[] = []): Promise<any> {
      this.calls.push([sql, values]);
      if (sql.includes("FROM medicine_tracking t")) {
        return [[{ medication_id: 7, user_id: 1, stock_enabled: 0, quantity: null, unit: null,
          quantity_per_dose: null, quantity_by_time: null, low_threshold: null, cycle: 1,
          course_end_text: target, name: "Test med", dosage: "1 tablet", instructions: null,
          active: 1, schedule_start_text: today, schedule_end_text: target }], undefined];
      }
      if (sql.includes("FROM medication_times WHERE medication_id=?")) return [[{ time_str: "09:00" }], undefined];
      if (sql.includes("FROM medicine_refill_reminders") && sql.includes("target_date BETWEEN")) return [[], undefined];
      if (sql.includes("INSERT INTO medicine_refill_reminders")) {
        this.reminderInserted = true;
        return [{ affectedRows: 1, insertId: 42 }, undefined];
      }
      if (sql.includes("FROM medicine_refill_reminders") && sql.includes("dismissed_at IS NULL")) {
        return [[{ id: 42, medication_id: 7, cycle: 1, reason: "COURSE", target_date: target }], undefined];
      }
      return super.query(sql, values);
    }
  }
  const db = new DueReminderDb();
  const { accessToken } = await login(db);
  const response = await worker.fetch(authorized("/api/refill-reminders", accessToken), env(db));
  assert.equal(response.status, 200);
  const body = await response.json() as any;
  assert.equal(body.reminders.length, 1);
  const r = body.reminders[0];
  assert.equal(r.id, 42);
  assert.equal(r.medicationId, 7);
  assert.equal(r.medicineName, "Test med");
  assert.equal(r.reason, "COURSE");
  assert.equal(r.targetDate, target);
  assert.ok(typeof r.daysRemaining === "number");
});

test("dismissed reminder is excluded from results", async () => {
  class DismissedReminderDb extends BaseDb {
    override async query(sql: string, values: unknown[] = []): Promise<any> {
      this.calls.push([sql, values]);
      if (sql.includes("FROM medicine_tracking t")) {
        // Return one tracking row
        const target = new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10);
        return [[{ medication_id: 7, user_id: 1, stock_enabled: 0, quantity: null, unit: null,
          quantity_per_dose: null, quantity_by_time: null, low_threshold: null, cycle: 1,
          course_end_text: target, name: "Med", dosage: "1 tablet", instructions: null,
          active: 1, schedule_start_text: new Date().toISOString().slice(0, 10), schedule_end_text: target }], undefined];
      }
      if (sql.includes("FROM medication_times WHERE medication_id=?")) return [[{ time_str: "09:00" }], undefined];
      if (sql.includes("FROM medicine_refill_reminders") && sql.includes("target_date BETWEEN")) return [[], undefined];
      if (sql.includes("INSERT INTO medicine_refill_reminders")) return [{ affectedRows: 1 }, undefined];
      if (sql.includes("FROM medicine_refill_reminders") && sql.includes("dismissed_at IS NULL")) {
        // Simulate dismissed: empty rows (dismissed_at IS NULL filter excludes it)
        return [[], undefined];
      }
      return super.query(sql, values);
    }
  }
  const db = new DismissedReminderDb();
  const { accessToken } = await login(db);
  const response = await worker.fetch(authorized("/api/refill-reminders", accessToken), env(db));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { reminders: [] });
});

test("duplicate prevention: prior same-target reminder for a different cycle skips insert", async () => {
  const target = new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10);
  class DuplicateCheckDb extends BaseDb {
    insertCalled = false;
    override async query(sql: string, values: unknown[] = []): Promise<any> {
      this.calls.push([sql, values]);
      if (sql.includes("FROM medicine_tracking t")) {
        return [[{ medication_id: 7, user_id: 1, stock_enabled: 0, quantity: null, unit: null,
          quantity_per_dose: null, quantity_by_time: null, low_threshold: null, cycle: 2,
          course_end_text: target, name: "Med", dosage: "1 tablet", instructions: null,
          active: 1, schedule_start_text: new Date().toISOString().slice(0, 10), schedule_end_text: target }], undefined];
      }
      if (sql.includes("FROM medication_times WHERE medication_id=?")) return [[{ time_str: "09:00" }], undefined];
      if (sql.includes("FROM medicine_refill_reminders") && sql.includes("target_date BETWEEN")) {
        // Prior reminder exists for a different cycle with the same target_date
        return [[{ medication_id: 7, cycle: 1, target_date: target, reason: "COURSE" }], undefined];
      }
      if (sql.includes("INSERT INTO medicine_refill_reminders")) {
        this.insertCalled = true;
        return [{ affectedRows: 1 }, undefined];
      }
      return super.query(sql, values);
    }
  }
  const db = new DuplicateCheckDb();
  const { accessToken } = await login(db);
  const response = await worker.fetch(authorized("/api/refill-reminders", accessToken), env(db));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { reminders: [] });
  assert.equal(db.insertCalled, false, "INSERT must not run when a prior same-target reminder exists");
});

test("user ownership: query binds actor.id to both t.user_id and m.user_id", async () => {
  class OwnershipDb extends BaseDb {
    override async query(sql: string, values: unknown[] = []): Promise<any> {
      if (sql.includes("FROM medicine_tracking t")) {
        this.calls.push([sql, values]);
        return [[], undefined];
      }
      return super.query(sql, values);
    }
  }
  const db = new OwnershipDb();
  const { accessToken } = await login(db);
  await worker.fetch(authorized("/api/refill-reminders", accessToken), env(db));
  const trackingCall = db.calls.find(([sql]) => sql.includes("FROM medicine_tracking t") && sql.includes("JOIN medications"));
  assert.ok(trackingCall, "tracking query must be executed");
  assert.ok(trackingCall[0].includes("t.user_id=?"), "must filter by t.user_id");
  assert.ok(trackingCall[0].includes("m.user_id=?"), "must filter by m.user_id");
  assert.equal(trackingCall[1][0], patient.id);
  assert.equal(trackingCall[1][1], patient.id);
});

test("caregiver receives 403", async () => {
  const db = new BaseDb();
  db.actor = caregiver;
  const session = await login(db, caregiver.email);
  const response = await worker.fetch(authorized("/api/refill-reminders", session.accessToken), env(db));
  assert.equal(response.status, 403);
});

test("refill reminder reads stay batched as the medicine count grows", async () => {
  const calls: Array<[string, unknown[]]> = [];
  const db = {
    async query(sql: string, values: unknown[] = []): Promise<any> {
      calls.push([sql, values]);
      if (sql.includes("FROM medicine_tracking t")) return [[7, 8, 9].map(id => ({
        medication_id: id, user_id: 1, stock_enabled: 0, cycle: 1,
        course_end_text: "2026-10-12", schedule_start_text: "2026-10-01", schedule_end_text: "2026-10-12",
        name: `Medicine ${id}`, dosage: "1 tablet", active: 1
      }))];
      if (sql.includes("FROM medication_times WHERE medication_id IN"))
        return [[7, 8, 9].map(id => ({ medication_id: id, time_str: "09:00" }))];
      if (sql.includes("FROM medicine_refill_reminders") && sql.includes("target_date BETWEEN")) return [[]];
      if (sql.includes("FROM medicine_refill_reminders") && sql.includes("dismissed_at IS NULL"))
        return [[7, 8, 9].map(id => ({ id, medication_id: id, cycle: 1, reason: "COURSE", target_date: "2026-10-12" }))];
      return [{ affectedRows: 1 }];
    }
  };
  const notices = await dueRefillReminders(db as any, 1, "UTC", new Date("2026-10-11T12:00:00Z"));
  assert.equal(notices.length, 3);
  assert.equal(calls.filter(([sql]) => sql.includes("FROM medication_times WHERE medication_id IN")).length, 1);
  assert.equal(calls.filter(([sql]) => sql.includes("FROM medicine_refill_reminders") && sql.includes("target_date BETWEEN")).length, 1);
  assert.equal(calls.filter(([sql]) => sql.includes("FROM medicine_refill_reminders") && sql.includes("dismissed_at IS NULL")).length, 1);
  assert.equal(calls.filter(([sql]) => sql.startsWith("INSERT INTO medicine_refill_reminders")).length, 1);
  assert.doesNotMatch(calls[0][0], /\bFOR UPDATE\b/i,
    "refill discovery is advisory and must not hold all medicine tracking rows while it calculates reminders");
});

test("actor without time_zone receives 409", async () => {
  const noZonePatient = { ...patient, time_zone: null };
  class NoZoneDb extends BaseDb {
    override async query(sql: string, values: unknown[] = []): Promise<any> {
      if (sql.includes("FROM users WHERE email=?")) return [[noZonePatient], undefined];
      if (sql.includes("FROM users WHERE id=?")) return [[noZonePatient], undefined];
      return super.query(sql, values);
    }
  }
  const db = new NoZoneDb();
  const { accessToken } = await login(db);
  const response = await worker.fetch(authorized("/api/refill-reminders", accessToken), env(db));
  assert.equal(response.status, 409);
});

test("timezone: query executes with actor.time_zone applied via canonicalTimeZone", async () => {
  const kolkataPatient = { ...patient, time_zone: "Asia/Kolkata" };
  class KolkataDb extends BaseDb {
    override async query(sql: string, values: unknown[] = []): Promise<any> {
      if (sql.includes("FROM users WHERE email=?")) return [[kolkataPatient], undefined];
      if (sql.includes("FROM users WHERE id=?")) return [[kolkataPatient], undefined];
      if (sql.includes("FROM medicine_tracking t")) {
        this.calls.push([sql, values]);
        return [[], undefined];
      }
      return super.query(sql, values);
    }
  }
  const db = new KolkataDb();
  const { accessToken } = await login(db);
  const response = await worker.fetch(authorized("/api/refill-reminders", accessToken), env(db));
  // If time_zone is valid, proceeds to query tracking (not 409)
  assert.equal(response.status, 200);
  assert.ok(db.calls.some(([sql]) => sql.includes("FROM medicine_tracking t")));
});
