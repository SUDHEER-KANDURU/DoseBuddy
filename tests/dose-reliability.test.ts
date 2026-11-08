import test from "node:test";
import assert from "node:assert/strict";
import worker from "../cloudflare-worker/index.ts";
import { transact } from "../cloudflare-worker/dose-occurrences.ts";

const patient = {
  id: 27,
  email: "patient27@example.test",
  password_hash: "password123",
  name: "Patient 27",
  role: "PATIENT",
  time_zone: "UTC",
  accepted_terms: 1
};

const caregiver = {
  id: 28,
  email: "caregiver28@example.test",
  password_hash: "password123",
  name: "Caregiver 28",
  role: "CAREGIVER",
  patient_email: patient.email,
  time_zone: "UTC",
  accepted_terms: 1
};

const otherUser = {
  id: 99,
  email: "stranger99@example.test",
  password_hash: "password123",
  name: "Stranger 99",
  role: "PATIENT",
  time_zone: "UTC",
  accepted_terms: 1
};

class ReliabilityMockDb {
  calls: Array<[string, unknown[]]> = [];
  occurrences: any[] = [];
  intakeLogs: any[] = [];
  medications: any[] = [
    {
      id: 101,
      user_id: 27,
      name: "Amoxicillin",
      dosage: "500mg",
      instructions: "Take with water",
      start_date: "2026-01-01",
      end_date: "2026-12-31",
      active: 1,
      schedule_version: 1
    }
  ];
  medicationTimes: any[] = [
    {
      id: 1,
      medication_id: 101,
      time_of_day: "09:00:00"
    }
  ];

  async query(statement: string, values: unknown[] = []): Promise<any> {
    this.calls.push([statement, values]);

    // User lookups
    if (statement.includes("FROM users WHERE email=?")) {
      const email = String(values[0]);
      if (email === caregiver.email) return [[caregiver], undefined];
      if (email === otherUser.email) return [[otherUser], undefined];
      return [[patient], undefined];
    }
    if (statement.includes("FROM users WHERE id=?")) {
      const id = Number(values[0]);
      if (id === caregiver.id) return [[caregiver], undefined];
      if (id === otherUser.id) return [[otherUser], undefined];
      return [[patient], undefined];
    }

    // Medications active scheduled lookup for /api/logs/mark and batch
    if (statement.includes("FROM medications m") && statement.includes("WHERE m.id=?")) {
      const medId = Number(values[0]);
      const med = this.medications.find(m => m.id === medId);
      if (!med) return [[], undefined];
      return [[{ ...med, time_of_day: "09:00:00" }], undefined];
    }

    // Today medication discovery
    if (statement.includes("FROM medications m") && statement.includes("WHERE m.user_id=?")) {
      const targetUserId = Number(values[0]);
      if (targetUserId !== 27) return [[], undefined];
      return [[
        {
          med_id: 101,
          med_name: "Amoxicillin",
          dosage: "500mg",
          instructions: "Take with water",
          start_date: "2026-01-01",
          end_date: "2026-12-31",
          active: 1,
          schedule_version: 1,
          time_id: 1,
          time_of_day: "09:00:00"
        }
      ], undefined];
    }

    // Summary counts
    if (statement.includes("FROM intake_logs WHERE marker_user_id=? AND date>=?")) {
      const todayStr = new Date().toISOString().slice(0, 10);
      return [[{ day_str: todayStr, taken: 2, missed: 1 }], undefined];
    }

    // Intake logs query for today and batch checks
    if (statement.includes("FROM intake_logs WHERE marker_user_id=?")) {
      return [this.intakeLogs, undefined];
    }

    // Dose occurrences lookup
    if (statement.includes("FROM dose_occurrences")) {
      return [this.occurrences, undefined];
    }

    // Insert/update dose_occurrences
    if (statement.startsWith("INSERT INTO dose_occurrences")) {
      return [{ insertId: 501, affectedRows: 1 }, undefined];
    }
    if (statement.startsWith("UPDATE dose_occurrences")) {
      return [{ affectedRows: 1 }, undefined];
    }

    // Insert/update intake_logs
    if (statement.startsWith("INSERT INTO intake_logs")) {
      return [{ insertId: 601, affectedRows: 1 }, undefined];
    }
    if (statement.startsWith("UPDATE intake_logs")) {
      return [{ affectedRows: 1 }, undefined];
    }

    // Activities
    if (statement.startsWith("INSERT INTO activities")) {
      return [{ insertId: 701, affectedRows: 1 }, undefined];
    }

    return [{ affectedRows: 1, insertId: 999 }, undefined];
  }

  async beginTransaction() {}
  async commit() {}
  async rollback() {}
  async end() {}
}

function createEnv(db: ReliabilityMockDb): any {
  return {
    JWT_SECRET: "dosebuddy-test-secret",
    TEST_DB_FACTORY: async () => db
  };
}

async function getAuthToken(db: ReliabilityMockDb, user: typeof patient) {
  const res = await worker.fetch(new Request("https://dosebuddy.test/api/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: user.email, password: "password123" })
  }), createEnv(db));
  assert.equal(res.status, 200);
  const data = await res.json() as any;
  return data.accessToken;
}

function authRequest(path: string, token: string, method = "GET", body?: unknown) {
  return new Request(`https://dosebuddy.test${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body !== undefined ? { "content-type": "application/json" } : {})
    },
    body: body !== undefined ? JSON.stringify(body) : undefined
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// Test Suite
// ─────────────────────────────────────────────────────────────────────────────

test("GET /api/logs/today/27?date=2026-10-31 handles zero-date snooze_until without HTTP 500", async () => {
  const db = new ReliabilityMockDb();
  // Corrupt zero-date that previously caused RangeError: Invalid time value in new Date().toISOString()
  db.occurrences = [
    {
      id: 501,
      medication_id: 101,
      occurrence_id: 501,
      local_time: "09:00:00",
      state: "PENDING",
      snooze_until: "0000-00-00 00:00:00"
    }
  ];

  const token = await getAuthToken(db, patient);
  const response = await worker.fetch(
    authRequest("/api/logs/today/27?date=2026-10-31", token),
    createEnv(db)
  );

  assert.equal(response.status, 200);
  const data = await response.json() as any[];
  assert.equal(data.length, 1);
  assert.equal(data[0].medicationId, 101);
  assert.equal(data[0].time, "09:00");
  assert.equal(data[0].snooze_until, null); // Gracefully sanitized to null
});

test("GET /api/logs/today/27 handles valid snooze_until properly", async () => {
  const db = new ReliabilityMockDb();
  const validIso = "2026-10-31T10:30:00.000Z";
  db.occurrences = [
    {
      id: 501,
      medication_id: 101,
      occurrence_id: 501,
      local_time: "09:00",
      state: "PENDING",
      snooze_until: validIso
    }
  ];

  const token = await getAuthToken(db, patient);
  const response = await worker.fetch(
    authRequest("/api/logs/today/27?date=2026-10-31", token),
    createEnv(db)
  );

  assert.equal(response.status, 200);
  const data = await response.json() as any[];
  assert.equal(data.length, 1);
  assert.equal(data[0].snooze_until, validIso);
});

test("POST /api/logs/mark-missed-batch isolates per-item errors and handles deduplication", async () => {
  const db = new ReliabilityMockDb();
  const token = await getAuthToken(db, patient);

  // Batch with duplicates and valid items
  const payload = {
    doses: [
      { medicationId: 101, date: "2026-10-31", time: "09:00" },
      { medicationId: 101, date: "2026-10-31", time: "09:00" }, // duplicate
      { medicationId: 9999, date: "2026-10-31", time: "12:00" }  // non-existent med
    ]
  };

  const response = await worker.fetch(
    authRequest("/api/logs/mark-missed-batch?details=true", token, "POST", payload),
    createEnv(db)
  );

  const result = await response.json() as any;
  assert.equal(response.status, 200);
  assert.equal(result.created, 1);
  assert.equal(result.skipped, 1);
});

test("POST /api/logs/mark-missed-batch returns 403 when user is unauthorized for all batch items", async () => {
  const db = new ReliabilityMockDb();
  const strangerToken = await getAuthToken(db, otherUser);

  const payload = {
    doses: [
      { medicationId: 101, date: "2026-10-31", time: "09:00" }
    ]
  };

  const response = await worker.fetch(
    authRequest("/api/logs/mark-missed-batch", strangerToken, "POST", payload),
    createEnv(db)
  );

  assert.equal(response.status, 403);
});

test("Caregiver marking dose records intake and activity for the patient, not caregiver", async () => {
  const db = new ReliabilityMockDb();
  const caregiverToken = await getAuthToken(db, caregiver);

  const response = await worker.fetch(
    authRequest("/api/logs/mark", caregiverToken, "POST", {
      medicationId: 101,
      date: "2026-10-31",
      time: "09:00",
      status: "TAKEN"
    }),
    createEnv(db)
  );

  assert.equal(response.status, 200);

  // Verify intake_logs was called with patient.id (27), NOT caregiver.id (28)
  const intakeCall = db.calls.find(([sql]) => sql.startsWith("INSERT INTO intake_logs") || sql.startsWith("UPDATE intake_logs"));
  assert.ok(intakeCall, "intake_logs query should be executed");
  const values = intakeCall[1];
  assert.ok(values.includes(patient.id), "intake log should bind patient id 27");
  assert.ok(!values.includes(caregiver.id), "intake log should not bind caregiver id 28");

  // Verify activities was called with patient.id (27)
  const activityCall = db.calls.find(([sql]) => sql.startsWith("INSERT INTO activities"));
  assert.ok(activityCall, "activity query should be executed");
  assert.equal(activityCall[1][0], patient.id, "activity record must belong to patient");
});

test("GET /api/logs/summary/:userId includes both takenCount and missedCount for frontend consistency", async () => {
  const db = new ReliabilityMockDb();
  const token = await getAuthToken(db, patient);

  const response = await worker.fetch(
    authRequest("/api/logs/summary/27?days=7", token),
    createEnv(db)
  );

  assert.equal(response.status, 200);
  const data = await response.json() as any[];
  assert.ok(Array.isArray(data));
  const todayStr = new Date().toISOString().slice(0, 10);
  const todayEntry = data.find(d => d.date === todayStr);
  assert.ok(todayEntry);
  assert.equal(todayEntry.taken, 2);
  assert.equal(todayEntry.takenCount, 2);
  assert.equal(todayEntry.missed, 1);
  assert.equal(todayEntry.missedCount, 1);
});

test("transact automatically retries on MySQL deadlock (ER_LOCK_DEADLOCK)", async () => {
  let attempts = 0;
  const mockDb = {
    async beginTransaction() {},
    async commit() {},
    async rollback() {},
    async query(sql: string) {
      if (sql === "DO_WORK") {
        attempts++;
        if (attempts === 1) {
          const deadlockErr: any = new Error("Deadlock found when trying to get lock; try restarting transaction");
          deadlockErr.code = "ER_LOCK_DEADLOCK";
          deadlockErr.errno = 1213;
          throw deadlockErr;
        }
        return [{ success: true }];
      }
      return [];
    }
  };

  const result = await transact(mockDb, async () => {
    return await mockDb.query("DO_WORK");
  }, 3);

  assert.equal(attempts, 2, "transact should have retried once after deadlock");
  assert.deepEqual(result, [{ success: true }]);
});
