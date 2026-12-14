import test from "node:test";
import assert from "node:assert/strict";
import worker from "../cloudflare-worker/index.ts";

const patient = { id: 1, email: "patient@example.test", password_hash: "password123", name: "Patient", role: "PATIENT", time_zone: "UTC", accepted_terms: 1 };
const otherPatient = { id: 99, email: "other@example.test", password_hash: "password123", name: "Other", role: "PATIENT", time_zone: "UTC", accepted_terms: 1 };

function noTableError(tableName: string) {
  return Object.assign(new Error(`Table 'dosebuddy_test.${tableName}' doesn't exist`), { code: "ER_NO_SUCH_TABLE", errno: 1146 });
}

class BaseDb {
  calls: Array<[string, unknown[]]> = [];
  actor: any = patient;
  dismissAffectedRows = 1;
  async query(statement: string, values: unknown[] = []): Promise<any> {
    this.calls.push([statement, values]);
    if (statement.includes("FROM users WHERE email=?")) return [[this.actor], undefined];
    if (statement.includes("FROM users WHERE id=?")) return [[this.actor], undefined];
    if (statement.startsWith("UPDATE medicine_refill_reminders SET dismissed_at")) {
      return [{ affectedRows: this.dismissAffectedRows }, undefined];
    }
    return [{ affectedRows: 1, insertId: 1 }, undefined];
  }
  async beginTransaction() {}
  async commit() {}
  async rollback() {}
  async end() {}
}

function env(db: BaseDb, additions: Record<string, unknown> = {}): any {
  return { ...additions, JWT_SECRET: "dismissal-test-secret", TEST_DB_FACTORY: async () => db };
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

function dismissRequest(id: number, token: string) {
  return new Request(`https://dosebuddy.test/api/refill-reminders/${id}/dismiss`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}` }
  });
}

test("reminder dismissal with schema available returns { dismissed: true }", async () => {
  const db = new BaseDb();
  db.dismissAffectedRows = 1;
  const { accessToken } = await login(db);
  const response = await worker.fetch(dismissRequest(45, accessToken), env(db));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { dismissed: true });
  const updateCall = db.calls.find(([sql]) => sql.startsWith("UPDATE medicine_refill_reminders SET dismissed_at"));
  assert.ok(updateCall, "UPDATE query must be executed");
  assert.equal(updateCall[1][0], 45, "must bind reminder id");
  assert.equal(updateCall[1][1], patient.id, "must bind actor.id");
});

test("reminder does not exist (affectedRows=0): returns 404", async () => {
  const db = new BaseDb();
  db.dismissAffectedRows = 0;
  const { accessToken } = await login(db);
  const response = await worker.fetch(dismissRequest(999, accessToken), env(db));
  assert.equal(response.status, 404);
  const body = await response.json() as any;
  assert.ok(body.message);
});

test("medicine_refill_reminders table missing: returns 404 (not 500)", async () => {
  class MissingTableDb extends BaseDb {
    override async query(sql: string, values: unknown[] = []): Promise<any> {
      if (sql.startsWith("UPDATE medicine_refill_reminders SET dismissed_at")) {
        this.calls.push([sql, values]);
        throw noTableError("medicine_refill_reminders");
      }
      return super.query(sql, values);
    }
  }
  const db = new MissingTableDb();
  const { accessToken } = await login(db);
  const response = await worker.fetch(dismissRequest(45, accessToken), env(db));
  assert.equal(response.status, 404, "missing table must return 404 not 500");
  const body = await response.json() as any;
  assert.ok(body.message);
});

test("repeated dismissal is idempotent: second POST on already-dismissed reminder returns { dismissed: true }", async () => {
  // COALESCE(dismissed_at, UTC_TIMESTAMP(3)) preserves first timestamp;
  // affectedRows=1 when superseded_at IS NULL still matches → dismissed: true
  const db = new BaseDb();
  db.dismissAffectedRows = 1;
  const { accessToken } = await login(db);
  const first = await worker.fetch(dismissRequest(45, accessToken), env(db));
  assert.equal(first.status, 200);
  assert.deepEqual(await first.json(), { dismissed: true });
  const second = await worker.fetch(dismissRequest(45, accessToken), env(db));
  assert.equal(second.status, 200);
  assert.deepEqual(await second.json(), { dismissed: true });
});

test("unauthorized dismissal: actor.id differs from reminder owner returns 404", async () => {
  // The WHERE clause includes user_id=? bound to actor.id.
  // A reminder owned by a different user causes affectedRows=0.
  class WrongUserDb extends BaseDb {
    override async query(sql: string, values: unknown[] = []): Promise<any> {
      if (sql.startsWith("UPDATE medicine_refill_reminders SET dismissed_at")) {
        this.calls.push([sql, values]);
        // Simulate the WHERE user_id=actor.id not matching the reminder's real owner
        return [{ affectedRows: 0 }, undefined];
      }
      return super.query(sql, values);
    }
  }
  const db = new WrongUserDb();
  const { accessToken } = await login(db); // logged in as patient (id=1)
  const response = await worker.fetch(dismissRequest(45, accessToken), env(db));
  assert.equal(response.status, 404, "cross-user dismiss must return 404");
  // Confirm actor.id was bound in the query
  const updateCall = db.calls.find(([sql]) => sql.startsWith("UPDATE medicine_refill_reminders SET dismissed_at"));
  assert.ok(updateCall);
  assert.equal(updateCall[1][1], patient.id, "must bind actor.id as ownership check");
});
