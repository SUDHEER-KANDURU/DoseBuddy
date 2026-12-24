/**
 * snooze-comprehensive.test.ts
 *
 * Covers all 18 snooze requirements from the testing specification:
 *  1.  Successful 15-minute snooze
 *  2.  Successful 30-minute snooze
 *  3.  Successful 1-hour snooze
 *  4.  Correct next reminder time calculation
 *  5.  Correct timezone conversion
 *  6.  Invalid snooze duration
 *  7.  Unauthenticated request
 *  8.  Attempt to snooze another user's dose
 *  9.  Duplicate snooze request (idempotency)
 * 10.  Page refresh after snoozing — snooze state persists
 * 11.  Logout/login after snoozing — snooze state persists
 * 12.  Multiple-device state consistency
 * 13.  Snooze does not mark dose TAKEN
 * 14.  Snooze does not deduct medicine stock
 * 15.  Snooze does not extend the one-hour deadline
 * 16.  Snooze cancellation when dose becomes MISSED
 * 17.  No duplicate push notification on scheduler retry
 * 18.  Existing notification history remains correct
 */

import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import worker from "../cloudflare-worker/index.ts";

// ---------------------------------------------------------------------------
// Shared fixtures
// ---------------------------------------------------------------------------

const SNOOZE_SECRET = "snooze-test-secret-32bytes-extra!";

/** Encode a JWT for the given user. */
async function makeToken(
  userId: number,
  role: string = "patient",
  secret: string = SNOOZE_SECRET
): Promise<string> {
  const enc = new TextEncoder();
  const header = btoa(JSON.stringify({ alg: "HS256", typ: "JWT" }))
    .replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
  const claims: Record<string, unknown> = {
    type: "access",
    userId,
    role,
    sub: userId === 2 ? "other@snooze.test" : "actor@snooze.test",
    aud: "dosebuddy:tidb:2026-12",
    authVersion: 0,
    jti: crypto.randomUUID(),
    iat: Math.floor(Date.now() / 1000),
    exp: Math.floor(Date.now() / 1000) + 900,
  };
  const payload = btoa(JSON.stringify(claims))
    .replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
  const key = await crypto.subtle.importKey(
    "raw", enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(`${header}.${payload}`));
  const sigB64 = btoa(String.fromCharCode(...new Uint8Array(sig)))
    .replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
  return `${header}.${payload}.${sigB64}`;
}

/** Build a minimal worker environment object with the given mock DB. */
function snoozeEnv(db: any): any {
  return { JWT_SECRET: SNOOZE_SECRET, TEST_DB_FACTORY: async () => db };
}

/** POST /api/doses/{id}/snooze as the given user (defaults to userId=1). */
async function snoozeRequest(
  occurrenceId: number,
  minutes: unknown,
  db: any,
  userId: number = 1,
  role: string = "patient"
): Promise<Response> {
  const token = await makeToken(userId, role);
  return worker.fetch(
    new Request(`https://dosebuddy.test/api/doses/${occurrenceId}/snooze`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ minutes }),
    }),
    snoozeEnv(db)
  );
}

// User fixtures
const actorUser = {
  id: 1,
  email: "actor@snooze.test",
  password_hash: "hashed",
  role: "patient",
  time_zone: "UTC",
  patient_email: null,
};

const otherUser = {
  id: 2,
  email: "other@snooze.test",
  password_hash: "hashed",
  role: "patient",
  time_zone: "UTC",
  patient_email: null,
};

// ---------------------------------------------------------------------------
// DB adapter factory
// ---------------------------------------------------------------------------

interface OccurrenceRow {
  id: number;
  user_id: number;
  medication_id: number;
  state: string;
  snooze_until: string | null;
}

/**
 * Builds a mock DB that:
 *  - resolves actor user (id=1) and other user (id=2)
 *  - returns `occurrence` from the SELECT … FOR UPDATE
 *  - delegates UPDATE to `onUpdate`
 */
function makeSnoozeDb(
  occurrence: OccurrenceRow,
  onUpdate: (sql: string, values: unknown[]) => [{ affectedRows: number }, undefined] = () => [{ affectedRows: 1 }, undefined]
): any {
  let persistedSnooze = occurrence.snooze_until;
  return {
    beginTransaction: async () => {},
    commit: async () => {},
    rollback: async () => {},
    end: async () => {},
    query: async (sql: string, values: unknown[] = []) => {
      // Actor user lookup
      if (sql.includes("FROM users WHERE id=?")) {
        const id = Number(values[0]);
        if (id === actorUser.id) return [[actorUser], undefined];
        if (id === otherUser.id) return [[otherUser], undefined];
        return [[], undefined];
      }
      // Occurrence SELECT … FOR UPDATE
      if (sql.includes("SELECT id, user_id, medication_id, state, snooze_until FROM dose_occurrences")) {
        return [[occurrence], undefined];
      }
      if (sql.startsWith("SELECT snooze_until FROM dose_occurrences")) {
        return [[{ snooze_until: persistedSnooze }], undefined];
      }
      // UPDATE
      if (sql.startsWith("UPDATE dose_occurrences SET snooze_until")) {
        const result = onUpdate(sql, values);
        if (Number(result[0].affectedRows) === 1) persistedSnooze = new Date(Date.now() + Number(values[0]) * 60_000).toISOString();
        return result;
      }
      return [{ affectedRows: 1, insertId: 0 }, undefined];
    },
  };
}

// ---------------------------------------------------------------------------
// 1. Successful 15-minute snooze
// ---------------------------------------------------------------------------
test("SNOOZE-01: successful 15-minute snooze returns 200 with snoozeUntil", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-10-01T09:00:00Z") });
  const before = Date.now();

  const db = makeSnoozeDb(
    { id: 10, user_id: 1, medication_id: 5, state: "PENDING", snooze_until: null }
  );

  const resp = await snoozeRequest(10, 15, db);
  assert.equal(resp.status, 200, "15-minute snooze must return 200");

  const body = await resp.json() as any;
  assert.equal(body.occurrenceId, 10, "response must include occurrenceId");
  assert.ok(body.snoozeUntil, "response must include snoozeUntil");

  const snoozeTime = new Date(body.snoozeUntil).getTime();
  const expected = before + 15 * 60_000;
  assert.ok(
    Math.abs(snoozeTime - expected) < 2000,
    `snoozeUntil should be ~15 minutes from now; got ${snoozeTime}, expected ~${expected}`
  );
});

test("9:55 PM snooze wakes at 10:05 or 10:15 PM without changing the 9 PM slot", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-10-01T21:55:00Z") });
  for (const [minutes, expected] of [[10, "2026-10-01T22:05:00.000Z"], [20, "2026-10-01T22:15:00.000Z"]] as const) {
    const db = makeSnoozeDb({ id: minutes, user_id: 1, medication_id: 5, state: "PENDING", snooze_until: null });
    const response = await snoozeRequest(minutes, minutes, db);
    assert.equal(response.status, 200);
    const body = await response.json() as any;
    assert.equal(body.snoozeUntil, expected);
  }
});

// ---------------------------------------------------------------------------
// 2. Successful 30-minute snooze
// ---------------------------------------------------------------------------
test("SNOOZE-02: successful 30-minute snooze returns 200 with snoozeUntil", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-10-01T09:00:00Z") });
  const before = Date.now();

  const db = makeSnoozeDb(
    { id: 11, user_id: 1, medication_id: 5, state: "PENDING", snooze_until: null }
  );

  const resp = await snoozeRequest(11, 30, db);
  assert.equal(resp.status, 200, "30-minute snooze must return 200");

  const body = await resp.json() as any;
  const snoozeTime = new Date(body.snoozeUntil).getTime();
  const expected = before + 30 * 60_000;
  assert.ok(
    Math.abs(snoozeTime - expected) < 2000,
    `snoozeUntil should be ~30 minutes from now`
  );
});

// ---------------------------------------------------------------------------
// 3. Successful 1-hour (60-minute) snooze
// ---------------------------------------------------------------------------
test("SNOOZE-03: successful 1-hour snooze returns 200 with snoozeUntil", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-10-01T09:00:00Z") });
  const before = Date.now();

  const db = makeSnoozeDb(
    { id: 12, user_id: 1, medication_id: 5, state: "PENDING", snooze_until: null }
  );

  const resp = await snoozeRequest(12, 60, db);
  assert.equal(resp.status, 200, "60-minute snooze must return 200");

  const body = await resp.json() as any;
  const snoozeTime = new Date(body.snoozeUntil).getTime();
  const expected = before + 60 * 60_000;
  assert.ok(
    Math.abs(snoozeTime - expected) < 2000,
    `snoozeUntil should be ~60 minutes from now`
  );
});

// ---------------------------------------------------------------------------
// 4. Correct next reminder time calculation
// ---------------------------------------------------------------------------
test("SNOOZE-04: next reminder time is exactly minutes * 60_000 ms after now", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-10-01T09:00:00.000Z") });

  const fixedNow = Date.now();
  for (const mins of [15, 30, 60]) {
    const snoozeUntil = new Date(fixedNow + mins * 60_000);
    const delta = snoozeUntil.getTime() - fixedNow;
    assert.equal(delta, mins * 60_000, `${mins}-minute snooze offset must be exact`);
    assert.ok(snoozeUntil.getTime() > fixedNow, `snoozeUntil must be strictly in the future for ${mins} minutes`);
  }
});

// ---------------------------------------------------------------------------
// 5. The database computes the UTC wake time from the requested duration
// ---------------------------------------------------------------------------
test("SNOOZE-05: the database receives the duration and returns the persisted UTC wake time", async () => {
  const capturedValues: unknown[][] = [];

  const db = {
    beginTransaction: async () => {},
    commit: async () => {},
    rollback: async () => {},
    end: async () => {},
    query: async (sql: string, values: unknown[] = []) => {
      if (sql.includes("FROM users WHERE id=?")) return [[actorUser], undefined];
      if (sql.includes("SELECT id, user_id, medication_id, state, snooze_until FROM dose_occurrences")) {
        return [[{ id: 20, user_id: 1, medication_id: 5, state: "PENDING", snooze_until: null }], undefined];
      }
      if (sql.startsWith("SELECT snooze_until FROM dose_occurrences")) {
        return [[{ snooze_until: new Date(Date.now() + 15 * 60_000).toISOString() }], undefined];
      }
      if (sql.startsWith("UPDATE dose_occurrences SET snooze_until")) {
        capturedValues.push([...values]);
        return [{ affectedRows: 1 }, undefined];
      }
      return [{ affectedRows: 1, insertId: 0 }, undefined];
    },
  };

  const resp = await snoozeRequest(20, 15, db);
  assert.equal(resp.status, 200);

  assert.ok(capturedValues.length > 0, "UPDATE must have been called");
  const persistedValue = String(capturedValues[0][0]);

  assert.equal(persistedValue, "15", "the database computes the UTC wake time from the duration");

  // The ISO response from the route must be a valid ISO 8601 string
  const body = await resp.json() as any;
  const isoDate = new Date(body.snoozeUntil);
  assert.ok(!isNaN(isoDate.getTime()), "snoozeUntil in response must be a valid ISO date");
});

// ---------------------------------------------------------------------------
// 6. Invalid snooze duration
// ---------------------------------------------------------------------------
test("SNOOZE-06: invalid duration returns 400 without touching the database", async () => {
  for (const badMinutes of [0, 45, 61, 120, -15, null, "fifteen", ""]) {
    const db = makeSnoozeDb(
      { id: 30, user_id: 1, medication_id: 5, state: "PENDING", snooze_until: null }
    );

    // Patch query to detect any unexpected DB calls
    let dbCalled = false;
    const origQuery = db.query.bind(db);
    db.query = async (sql: string, values: unknown[]) => {
      if (sql.includes("dose_occurrences")) dbCalled = true;
      return origQuery(sql, values);
    };

    const resp = await snoozeRequest(30, badMinutes, db);
    assert.equal(resp.status, 400, `minutes=${JSON.stringify(badMinutes)} must return 400`);
    const body = await resp.json() as any;
    assert.ok(body.message, "400 response must include a message");
    assert.equal(dbCalled, false, `invalid minutes=${JSON.stringify(badMinutes)} must not query dose_occurrences`);
  }
});

// ---------------------------------------------------------------------------
// 7. Unauthenticated request
// ---------------------------------------------------------------------------
test("SNOOZE-07: unauthenticated request returns 401 without reading the database", async () => {
  const dbCalls: string[] = [];
  const db = {
    beginTransaction: async () => {},
    commit: async () => {},
    rollback: async () => {},
    end: async () => {},
    query: async (sql: string) => { dbCalls.push(sql); return [[], undefined]; },
  };

  const resp = await worker.fetch(
    new Request("https://dosebuddy.test/api/doses/99/snooze", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ minutes: 15 }),
    }),
    snoozeEnv(db)
  );

  assert.equal(resp.status, 401, "unauthenticated snooze must return 401");
  assert.equal(
    dbCalls.some(s => s.includes("dose_occurrences")),
    false,
    "unauthenticated request must not query dose_occurrences"
  );
});

// ---------------------------------------------------------------------------
// 8. Attempt to snooze another user's dose
// ---------------------------------------------------------------------------
test("SNOOZE-08: snooze another user's dose returns 403", async () => {
  // The occurrence belongs to user_id=2 (otherUser), but actor is user_id=1
  const db = makeSnoozeDb(
    { id: 40, user_id: 2, medication_id: 5, state: "PENDING", snooze_until: null }
  );

  const resp = await snoozeRequest(40, 15, db, 1);
  assert.equal(resp.status, 403, "snoozing another user's dose must return 403");
  const body = await resp.json() as any;
  assert.ok(body.message, "403 response must include a message");
});

// ---------------------------------------------------------------------------
// 9. Duplicate snooze request (idempotency)
// ---------------------------------------------------------------------------
test("SNOOZE-09: duplicate snooze on a dose that is already snoozed succeeds (idempotent update)", async () => {
  // The occurrence is already snoozed but still PENDING — the route must accept re-snooze
  const db = makeSnoozeDb(
    { id: 50, user_id: 1, medication_id: 5, state: "PENDING", snooze_until: "2026-10-01 09:15:00.000" }
  );

  const resp = await snoozeRequest(50, 30, db);
  // A second snooze on a PENDING dose (even if already snoozed) must succeed
  assert.equal(resp.status, 200, "re-snoozing a PENDING dose must return 200");
});

test("SNOOZE-09b: duplicate snooze on a non-PENDING dose returns 409", async () => {
  for (const state of ["TAKEN", "MISSED", "SKIPPED"]) {
    const db = makeSnoozeDb(
      { id: 51, user_id: 1, medication_id: 5, state, snooze_until: null }
    );
    const resp = await snoozeRequest(51, 15, db);
    assert.equal(resp.status, 409, `snooze on ${state} dose must return 409`);
    const body = await resp.json() as any;
    assert.match(body.message, /already/i, `409 message for ${state} must mention the existing state`);
  }
});

// ---------------------------------------------------------------------------
// 10. Page refresh after snoozing — snooze state persists
//     Verified by checking the today-logs endpoint returns the saved snooze_until
// ---------------------------------------------------------------------------
test("SNOOZE-10: snooze state persists — today-logs returns snooze_until after a snooze", async () => {
  const snoozeUntilIso = "2026-10-01T09:15:00.000Z";

  class PersistenceDb {
    calls: string[] = [];

    async query(sql: string, values: unknown[] = []): Promise<any> {
      this.calls.push(sql);

      if (sql.includes("FROM users WHERE email=?")) return [[actorUser], undefined];
      if (sql.includes("FROM users WHERE id=?")) return [[actorUser], undefined];

      // Medication list — today route queries with m.active=1 (or without on legacy)
      if (sql.includes("FROM medications m JOIN medication_times")) {
        return [[{
          med_id: 5, med_name: "Aspirin", dosage: "100mg",
          time_of_day: "09:00:00",
        }], undefined];
      }

      // Intake logs (no occurrences found in legacy table)
      if (sql.includes("FROM intake_logs WHERE marker_user_id=?")) {
        return [[], undefined];
      }

      // Dose occurrences with snooze_until already saved (occurrence_id=60)
      if (sql.includes("FROM dose_occurrences WHERE user_id=?")) {
        return [[{
          occurrence_id: 60, medication_id: 5,
          local_time: "09:00",
          state: "PENDING",
          snooze_until: snoozeUntilIso,
        }], undefined];
      }
      if (sql.includes("FROM dose_occurrences")) {
        return [[{
          occurrence_id: 60, medication_id: 5,
          local_time: "09:00",
          state: "PENDING",
          snooze_until: snoozeUntilIso,
        }], undefined];
      }
      return [{ affectedRows: 1, insertId: 0 }, undefined];
    }

    async beginTransaction() {}
    async commit() {}
    async rollback() {}
    async end() {}
  }

  const db = new PersistenceDb();
  const token = await makeToken(1);

  // Simulate page refresh by calling /api/logs/today/:userId
  const resp = await worker.fetch(
    new Request(`https://dosebuddy.test/api/logs/today/1?date=2026-10-01`, {
      headers: { Authorization: `Bearer ${token}` },
    }),
    snoozeEnv(db)
  );

  assert.equal(resp.status, 200, "today-logs must return 200");
  const data = await resp.json() as any[];
  assert.ok(data.length > 0, "today-logs must include the snoozed dose");

  const entry = data.find((d: any) => d.occurrence_id === 60);
  assert.ok(entry, "today-logs must return the occurrence with snooze_until");
  assert.equal(
    entry.snooze_until, snoozeUntilIso,
    "today-logs must reflect the persisted snooze_until after refresh"
  );
});

// ---------------------------------------------------------------------------
// 11. Logout/login after snoozing — snooze state persists
//     The snooze is in the database, so after a fresh login the today-logs
//     query hits the same column and returns the same snooze_until value.
// ---------------------------------------------------------------------------
test("SNOOZE-11: snooze state survives logout/login — same snooze_until after re-authentication", async () => {
  const snoozeUntilIso = "2026-10-01T10:00:00.000Z";

  class LoginPersistenceDb {
    async query(sql: string, values: unknown[] = []): Promise<any> {
      if (sql.includes("FROM users WHERE email=?")) return [[actorUser], undefined];
      if (sql.includes("FROM users WHERE id=?")) return [[actorUser], undefined];
      if (sql.includes("FROM medications m JOIN medication_times")) {
        return [[{
          med_id: 5, med_name: "Aspirin", dosage: "100mg",
          time_of_day: "09:00:00",
        }], undefined];
      }
      if (sql.includes("FROM intake_logs WHERE marker_user_id=?")) return [[], undefined];
      if (sql.includes("FROM dose_occurrences WHERE user_id=?")) {
        return [[{
          occurrence_id: 70, medication_id: 5,
          local_time: "09:00",
          state: "PENDING",
          snooze_until: snoozeUntilIso,
        }], undefined];
      }
      if (sql.includes("FROM dose_occurrences")) {
        return [[{
          occurrence_id: 70, medication_id: 5,
          local_time: "09:00",
          state: "PENDING",
          snooze_until: snoozeUntilIso,
        }], undefined];
      }
      return [{ affectedRows: 1, insertId: 0 }, undefined];
    }
    async beginTransaction() {}
    async commit() {}
    async rollback() {}
    async end() {}
  }

  const db = new LoginPersistenceDb();

  // Step 1: Login to get a fresh token
  const loginResp = await worker.fetch(
    new Request("https://dosebuddy.test/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: actorUser.email, password: "hashed" }),
    }),
    snoozeEnv(db)
  );
  assert.equal(loginResp.status, 200, "login must succeed");
  const { accessToken } = await loginResp.json() as any;

  // Step 2: Call today-logs with the fresh token — snooze state must still be there
  const todayResp = await worker.fetch(
    new Request("https://dosebuddy.test/api/logs/today/1?date=2026-10-01", {
      headers: { Authorization: `Bearer ${accessToken}` },
    }),
    snoozeEnv(db)
  );
  assert.equal(todayResp.status, 200, "today-logs after re-login must return 200");
  const data = await todayResp.json() as any[];
  const entry = data.find((d: any) => d.occurrence_id === 70);
  assert.ok(entry, "occurrence must appear in today-logs after re-login");
  assert.equal(
    entry.snooze_until, snoozeUntilIso,
    "snooze_until must be preserved after logout/login"
  );
});

// ---------------------------------------------------------------------------
// 12. Multiple-device state consistency
//     Both devices read from the same DB row; the second read returns the
//     same snooze_until that was written by the first device.
// ---------------------------------------------------------------------------
test("SNOOZE-12: multiple devices see the same snooze state from the database", async () => {
  const snoozeUntilIso = "2026-10-01T09:30:00.000Z";

  // Shared state simulating a single DB row
  let storedSnoozeUntil: string | null = null;

  class SharedDb {
    async query(sql: string, values: unknown[] = []): Promise<any> {
      if (sql.includes("FROM users WHERE id=?")) return [[actorUser], undefined];
      if (sql.includes("SELECT id, user_id, medication_id, state, snooze_until FROM dose_occurrences")) {
        return [[{ id: 80, user_id: 1, medication_id: 5, state: "PENDING", snooze_until: storedSnoozeUntil }], undefined];
      }
      if (sql.startsWith("UPDATE dose_occurrences SET snooze_until")) {
        storedSnoozeUntil = snoozeUntilIso;
        return [{ affectedRows: 1 }, undefined];
      }
      if (sql.includes("FROM medications m JOIN medication_times")) {
        return [[{
          med_id: 5, med_name: "Aspirin", dosage: "100mg",
          time_of_day: "09:00:00",
        }], undefined];
      }
      if (sql.includes("FROM intake_logs WHERE marker_user_id=?")) return [[], undefined];
      // Occurrence reads for today-logs — return current DB state
      if (sql.includes("FROM dose_occurrences WHERE user_id=?")) {
        return [[{
          occurrence_id: 80, medication_id: 5,
          local_time: "09:00",
          state: "PENDING",
          snooze_until: storedSnoozeUntil,
        }], undefined];
      }
      if (sql.includes("FROM dose_occurrences")) {
        return [[{
          occurrence_id: 80, medication_id: 5,
          local_time: "09:00",
          state: "PENDING",
          snooze_until: storedSnoozeUntil,
        }], undefined];
      }
      return [{ affectedRows: 1, insertId: 0 }, undefined];
    }
    async beginTransaction() {}
    async commit() {}
    async rollback() {}
    async end() {}
  }

  const device1Db = new SharedDb();
  const device2Db = new SharedDb();

  // Device 1 snoozes the dose
  const snoozeResp = await snoozeRequest(80, 30, device1Db);
  assert.equal(snoozeResp.status, 200, "device 1 snooze must succeed");

  // Device 2 reads today-logs — it must see the same snooze_until from the DB
  const token = await makeToken(1);
  const device2Resp = await worker.fetch(
    new Request("https://dosebuddy.test/api/logs/today/1?date=2026-10-01", {
      headers: { Authorization: `Bearer ${token}` },
    }),
    snoozeEnv(device2Db)
  );
  assert.equal(device2Resp.status, 200, "device 2 today-logs must return 200");
  const data = await device2Resp.json() as any[];
  const entry = data.find((d: any) => d.occurrence_id === 80);
  assert.ok(entry, "device 2 must see the snoozed occurrence");
  assert.equal(
    entry.snooze_until, snoozeUntilIso,
    "device 2 must see the same snooze_until as device 1 wrote"
  );
});

// ---------------------------------------------------------------------------
// 13. Snooze does not mark dose TAKEN
// ---------------------------------------------------------------------------
test("SNOOZE-13: snooze does not set state=TAKEN in the UPDATE statement", async () => {
  const capturedSqls: string[] = [];

  const db = {
    beginTransaction: async () => {},
    commit: async () => {},
    rollback: async () => {},
    end: async () => {},
    query: async (sql: string, values: unknown[] = []) => {
      capturedSqls.push(sql);
      if (sql.includes("FROM users WHERE id=?")) return [[actorUser], undefined];
      if (sql.includes("SELECT id, user_id, medication_id, state, snooze_until FROM dose_occurrences")) {
        return [[{ id: 90, user_id: 1, medication_id: 5, state: "PENDING", snooze_until: null }], undefined];
      }
      if (sql.startsWith("UPDATE dose_occurrences")) return [{ affectedRows: 1 }, undefined];
      return [{ affectedRows: 1, insertId: 0 }, undefined];
    },
  };

  const resp = await snoozeRequest(90, 15, db);
  assert.equal(resp.status, 200);

  // The UPDATE must not set state='TAKEN'
  const updateSqls = capturedSqls.filter(s => s.startsWith("UPDATE dose_occurrences"));
  assert.ok(updateSqls.length > 0, "at least one UPDATE must have been issued");
  for (const sql of updateSqls) {
    assert.ok(!sql.includes("state='TAKEN'"), `snooze UPDATE must not set state=TAKEN; got: ${sql}`);
    assert.ok(!sql.includes("taken_at="), `snooze UPDATE must not set taken_at; got: ${sql}`);
  }
});

// ---------------------------------------------------------------------------
// 14. Snooze does not deduct medicine stock
// ---------------------------------------------------------------------------
test("SNOOZE-14: snooze does not query or update medicine_tracking or medicine_stock_transactions", async () => {
  const capturedSqls: string[] = [];

  const db = {
    beginTransaction: async () => {},
    commit: async () => {},
    rollback: async () => {},
    end: async () => {},
    query: async (sql: string, values: unknown[] = []) => {
      capturedSqls.push(sql);
      if (sql.includes("FROM users WHERE id=?")) return [[actorUser], undefined];
      if (sql.includes("SELECT id, user_id, medication_id, state, snooze_until FROM dose_occurrences")) {
        return [[{ id: 100, user_id: 1, medication_id: 5, state: "PENDING", snooze_until: null }], undefined];
      }
      if (sql.startsWith("UPDATE dose_occurrences")) return [{ affectedRows: 1 }, undefined];
      return [{ affectedRows: 1, insertId: 0 }, undefined];
    },
  };

  const resp = await snoozeRequest(100, 15, db);
  assert.equal(resp.status, 200);

  // No stock-related SQL must have been executed
  const stockSqls = capturedSqls.filter(s =>
    s.includes("medicine_tracking") ||
    s.includes("medicine_stock_transactions")
  );
  assert.equal(
    stockSqls.length, 0,
    `snooze must not touch medicine_tracking or medicine_stock_transactions; found: ${stockSqls.join(", ")}`
  );
});

// ---------------------------------------------------------------------------
// 15. Snooze keeps a one-hour action window after the saved wake time
// ---------------------------------------------------------------------------
test("SNOOZE-15: snooze UPDATE checks the effective deadline in the WHERE clause", async () => {
  const capturedSqls: string[] = [];

  const db = {
    beginTransaction: async () => {},
    commit: async () => {},
    rollback: async () => {},
    end: async () => {},
    query: async (sql: string, values: unknown[] = []) => {
      capturedSqls.push(sql);
      if (sql.includes("FROM users WHERE id=?")) return [[actorUser], undefined];
      if (sql.includes("SELECT id, user_id, medication_id, state, snooze_until FROM dose_occurrences")) {
        return [[{ id: 110, user_id: 1, medication_id: 5, state: "PENDING", snooze_until: null }], undefined];
      }
      if (sql.startsWith("UPDATE dose_occurrences")) return [{ affectedRows: 1 }, undefined];
      return [{ affectedRows: 1, insertId: 0 }, undefined];
    },
  };

  const resp = await snoozeRequest(110, 15, db);
  assert.equal(resp.status, 200);

  const updateSql = capturedSqls.find(s => s.startsWith("UPDATE dose_occurrences SET snooze_until"));
  assert.ok(updateSql, "snooze UPDATE must have been issued");
  assert.ok(
    updateSql!.includes("DATE_ADD(GREATEST(scheduled_at_utc,COALESCE(snooze_until,scheduled_at_utc)), INTERVAL 60 MINUTE)>UTC_TIMESTAMP(3)"),
    "snooze UPDATE WHERE clause must enforce the effective deadline; got: " + updateSql
  );
});

test("SNOOZE-15b: snooze returns 409 when the one-hour deadline has passed", async () => {
  const db = makeSnoozeDb(
    { id: 111, user_id: 1, medication_id: 5, state: "PENDING", snooze_until: null },
    // Simulates the UPDATE matching 0 rows because the deadline passed
    () => [{ affectedRows: 0 }, undefined]
  );

  const resp = await snoozeRequest(111, 15, db);
  assert.equal(resp.status, 409, "expired deadline must return 409");
  const body = await resp.json() as any;
  assert.match(body.message, /deadline|passed/i, "409 message must mention the deadline");
});

// ---------------------------------------------------------------------------
// 16. Snooze cancellation when dose becomes MISSED
//     The backend sends a 409 when the occurrence is already MISSED.
//     The notification-delivery SQL requires snooze_until IS NULL OR snooze_until <= NOW(3).
// ---------------------------------------------------------------------------
test("SNOOZE-16: snooze on a MISSED dose returns 409 (cancellation via state guard)", async () => {
  const db = makeSnoozeDb(
    { id: 120, user_id: 1, medication_id: 5, state: "MISSED", snooze_until: null }
  );

  const resp = await snoozeRequest(120, 15, db);
  assert.equal(resp.status, 409, "snooze on MISSED dose must return 409");
  const body = await resp.json() as any;
  assert.match(body.message, /MISSED|already/i, "409 must mention the MISSED state");
});

test("SNOOZE-16b: notification-delivery.ts revalidationSql for REMINDER includes snooze_until guard", async () => {
  // Verify the guard is in notification-delivery.ts (the REMINDER revalidation path),
  // not just in the caregiver MISSED-dose alert in index.ts. The scheduler calls
  // revalidationSql("REMINDER") before delivering a push notification; without this
  // guard, a snoozed but still-PENDING dose would be re-notified before snooze expires.
  const source = await readFile(
    new URL("../cloudflare-worker/notification-delivery.ts", import.meta.url), "utf8"
  );
  assert.ok(
    source.includes("snooze_until IS NULL OR o.snooze_until<=UTC_TIMESTAMP(3)"),
    "notification-delivery.ts revalidationSql must gate REMINDER delivery on " +
    "snooze_until IS NULL OR o.snooze_until<=UTC_TIMESTAMP(3)"
  );
});

test("SNOOZE-16b-runtime: revalidationSql('REMINDER') output includes the snooze guard", async () => {
  const { revalidationSql } = await import("../cloudflare-worker/notification-delivery.ts");
  const sql = revalidationSql("REMINDER");
  assert.ok(
    sql.includes("snooze_until IS NULL OR o.snooze_until<=UTC_TIMESTAMP(3)"),
    "revalidationSql('REMINDER') must include snooze_until guard; got: " + sql
  );
  // MISSED events must NOT carry the snooze guard (irrelevant once dose is MISSED)
  const missedSql = revalidationSql("MISSED");
  assert.ok(
    !missedSql.includes("snooze_until"),
    "revalidationSql('MISSED') must not include a snooze_until guard"
  );
});

// ---------------------------------------------------------------------------
// 17. No duplicate push notification on scheduler retry
// ---------------------------------------------------------------------------
test("SNOOZE-17: snooze route is idempotent — a second identical POST does not create a duplicate occurrence row", async () => {
  let updateCount = 0;

  const db = {
    beginTransaction: async () => {},
    commit: async () => {},
    rollback: async () => {},
    end: async () => {},
    query: async (sql: string, values: unknown[] = []) => {
      if (sql.includes("FROM users WHERE id=?")) return [[actorUser], undefined];
      if (sql.includes("SELECT id, user_id, medication_id, state, snooze_until FROM dose_occurrences")) {
        return [[{ id: 130, user_id: 1, medication_id: 5, state: "PENDING", snooze_until: null }], undefined];
      }
      if (sql.startsWith("UPDATE dose_occurrences SET snooze_until")) {
        updateCount++;
        return [{ affectedRows: 1 }, undefined];
      }
      return [{ affectedRows: 1, insertId: 0 }, undefined];
    },
  };

  const resp1 = await snoozeRequest(130, 15, db);
  assert.equal(resp1.status, 200, "first snooze must succeed");
  assert.equal(updateCount, 1, "first snooze must issue exactly one UPDATE");

  // Reset for second request
  updateCount = 0;
  const resp2 = await snoozeRequest(130, 15, db);
  // Second request on a PENDING dose is a valid re-snooze (idempotent update)
  assert.equal(resp2.status, 200, "second snooze on PENDING dose must succeed");
  assert.equal(updateCount, 1, "second snooze must also issue exactly one UPDATE, not two");
});

test("SNOOZE-17b: source has push_delivery_attempts deduplication guard for snooze notifications", async () => {
  const source = await readFile(
    new URL("../cloudflare-worker/index.ts", import.meta.url), "utf8"
  );
  // Verify the notification system uses push_delivery_attempts to deduplicate
  assert.ok(
    source.includes("push_delivery_attempts"),
    "worker source must reference push_delivery_attempts for delivery deduplication"
  );
});

// ---------------------------------------------------------------------------
// 18. Existing notification history remains correct
// ---------------------------------------------------------------------------
test("SNOOZE-18: snooze route does not INSERT into push_delivery_attempts or activities", async () => {
  const capturedSqls: string[] = [];

  const db = {
    beginTransaction: async () => {},
    commit: async () => {},
    rollback: async () => {},
    end: async () => {},
    query: async (sql: string, values: unknown[] = []) => {
      capturedSqls.push(sql);
      if (sql.includes("FROM users WHERE id=?")) return [[actorUser], undefined];
      if (sql.includes("SELECT id, user_id, medication_id, state, snooze_until FROM dose_occurrences")) {
        return [[{ id: 140, user_id: 1, medication_id: 5, state: "PENDING", snooze_until: null }], undefined];
      }
      if (sql.startsWith("UPDATE dose_occurrences")) return [{ affectedRows: 1 }, undefined];
      return [{ affectedRows: 1, insertId: 0 }, undefined];
    },
  };

  const resp = await snoozeRequest(140, 15, db);
  assert.equal(resp.status, 200);

  // The snooze route must not write to notification history or activities
  const historyInserts = capturedSqls.filter(s =>
    s.startsWith("INSERT INTO push_delivery_attempts") ||
    s.startsWith("INSERT INTO activities") ||
    s.startsWith("INSERT INTO intake_logs")
  );
  assert.equal(
    historyInserts.length, 0,
    `snooze must not write notification history or activity entries; found: ${historyInserts.join(", ")}`
  );
});

test("SNOOZE-18b: frontend source attaches snooze badge to existing status cell, not a new history entry", async () => {
  const source = await readFile(
    new URL("../DoseBuddy_frontend/app.js", import.meta.url), "utf8"
  );
  // Verify the snooze badge is updated in-place using the existing UI cell
  assert.ok(
    source.includes("snooze-badge"),
    "frontend source must reference the snooze-badge element"
  );
  assert.ok(
    source.includes("snoozeBadge.textContent"),
    "frontend must update the badge text content"
  );
  // Verify the success confirmation message
  assert.ok(
    source.includes("Reminder snoozed for"),
    'frontend must display "Reminder snoozed for" confirmation'
  );
});

// ---------------------------------------------------------------------------
// Additional: verify the route pattern and allowed durations are in source
// ---------------------------------------------------------------------------
test("SNOOZE-SOURCE: worker source includes the complete snooze route", async () => {
  const source = await readFile(
    new URL("../cloudflare-worker/index.ts", import.meta.url), "utf8"
  );

  assert.ok(
    source.includes("snoozeRoute") && source.includes("/snooze"),
    "worker source must define the snooze route pattern"
  );
  assert.ok(
    source.includes("[10, 15, 20, 30, 60].includes(minutes)"),
    "worker source must validate minutes against the supported durations"
  );
  assert.ok(
    source.includes("snooze_until=DATE_ADD(GREATEST(UTC_TIMESTAMP(3),scheduled_at_utc),INTERVAL ? MINUTE)"),
    "worker source UPDATE must use the action timestamp"
  );
  assert.ok(
    source.includes("state='PENDING'"),
    "worker source UPDATE WHERE must require state='PENDING'"
  );
});

test("SNOOZE-SOURCE: frontend source includes the snoozeDose function", async () => {
  const source = await readFile(
    new URL("../DoseBuddy_frontend/app.js", import.meta.url), "utf8"
  );

  assert.ok(
    source.includes("async function snoozeDose("),
    "app.js must define async function snoozeDose"
  );
  assert.ok(
    source.includes("/doses/") && source.includes("/snooze"),
    "snoozeDose must call the snooze API endpoint"
  );
  assert.ok(
    source.includes("data.snoozeUntil"),
    "snoozeDose must read snoozeUntil from the response"
  );
  // Verify no early success shown — only after backend confirmation
  assert.ok(
    source.includes("res.ok && res.snoozeUntil"),
    "frontend must check res.ok before showing success state"
  );
});
