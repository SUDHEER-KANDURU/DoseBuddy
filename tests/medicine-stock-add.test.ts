import test from "node:test";
import assert from "node:assert/strict";
import worker from "../cloudflare-worker/index.ts";

const patient = { id: 1, email: "patient@example.test", password_hash: "password123", name: "Patient", role: "PATIENT", time_zone: "UTC", accepted_terms: 1 };

function noTableError(tableName: string) {
  return Object.assign(new Error(`Table 'dosebuddy_test.${tableName}' doesn't exist`), { code: "ER_NO_SUCH_TABLE", errno: 1146 });
}

class BaseDb {
  calls: Array<[string, unknown[]]> = [];
  actor: any = patient;
  commits = 0;
  rollbacks = 0;
  medicationInsertId = 8;
  async query(statement: string, values: unknown[] = []): Promise<any> {
    this.calls.push([statement, values]);
    if (statement.includes("FROM users WHERE email=?")) return [[this.actor], undefined];
    if (statement.includes("FROM users WHERE id=?")) return [[this.actor], undefined];
    if (statement.startsWith("INSERT INTO medications")) return [{ insertId: this.medicationInsertId, affectedRows: 1 }, undefined];
    if (statement.startsWith("INSERT INTO medication_times")) return [{ affectedRows: 1 }, undefined];
    if (statement.startsWith("INSERT INTO medicine_tracking")) return [{ affectedRows: 1, insertId: 1 }, undefined];
    if (statement.startsWith("INSERT INTO medicine_stock_transactions")) return [{ affectedRows: 1, insertId: 2 }, undefined];
    if (statement.startsWith("SELECT id FROM medicine_refill_reminders")) return [[], undefined];
    if (statement.startsWith("INSERT INTO activities")) return [{ affectedRows: 1 }, undefined];
    return [{ affectedRows: 1, insertId: 1 }, undefined];
  }
  async beginTransaction() {}
  async commit() { this.commits++; }
  async rollback() { this.rollbacks++; }
  async end() {}
}

function env(db: BaseDb, additions: Record<string, unknown> = {}): any {
  return { ...additions, JWT_SECRET: "stock-add-test-secret", TEST_DB_FACTORY: async () => db };
}

async function login(db: BaseDb) {
  const response = await worker.fetch(new Request("https://dosebuddy.test/api/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: patient.email, password: "password123" })
  }), env(db));
  assert.equal(response.status, 200);
  return response.json() as Promise<any>;
}

function addMedicine(token: string, body: unknown) {
  return new Request("https://dosebuddy.test/api/medications/add", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body)
  });
}

const basePayload = {
  name: "Test tablet",
  dosage: "1 tablet",
  startDate: "2026-12-01",
  endDate: "2026-12-30",
  times: ["09:00"]
};

test("tracking disabled: medicine creation never touches optional stock tables", async () => {
  const db = new BaseDb();
  const { accessToken } = await login(db);
  const response = await worker.fetch(addMedicine(accessToken, basePayload), env(db));
  assert.equal(response.status, 200);
  assert.equal(db.commits, 1);
  assert.equal(db.calls.some(([sql]) => /medicine_tracking|medicine_stock_transactions|medicine_refill_reminders/.test(sql)), false,
    "plain medicines must not depend on any optional stock table");
});

test("tracking enabled with all tables present and valid input: commits both medicine and tracking rows", async () => {
  const db = new BaseDb();
  const { accessToken } = await login(db);
  const response = await worker.fetch(addMedicine(accessToken, {
    ...basePayload,
    stock: { enabled: true, initialQuantity: 30, unit: "TABLET", quantityPerDose: 1 }
  }), env(db));
  assert.equal(response.status, 200);
  assert.equal(db.commits, 1);
  assert.equal(db.rollbacks, 0);
  assert.ok(db.calls.some(([sql]) => sql.startsWith("INSERT INTO medications")), "must insert medication");
  assert.ok(db.calls.some(([sql]) => sql.startsWith("INSERT INTO medicine_tracking")), "must insert tracking");
  assert.ok(db.calls.some(([sql]) => sql.startsWith("INSERT INTO medicine_stock_transactions")), "must insert initial stock transaction");
});

test("tracking enabled + medicine_tracking missing: returns 503 with migration message", async () => {
  class MissingTrackingDb extends BaseDb {
    override async query(sql: string, values: unknown[] = []): Promise<any> {
      if (sql.startsWith("INSERT INTO medicine_tracking")) throw noTableError("medicine_tracking");
      return super.query(sql, values);
    }
  }
  const db = new MissingTrackingDb();
  const { accessToken } = await login(db);
  const response = await worker.fetch(addMedicine(accessToken, {
    ...basePayload,
    stock: { enabled: true, initialQuantity: 30, unit: "TABLET", quantityPerDose: 1 }
  }), env(db));
  assert.equal(response.status, 503);
  const body = await response.json() as any;
  assert.match(body.message, /migration/i);
  assert.ok(db.rollbacks > 0, "must rollback on error");
});

test("tracking enabled + medicine_stock_transactions missing (partial migration): 503 and rollback", async () => {
  class MissingTransactionsDb extends BaseDb {
    override async query(sql: string, values: unknown[] = []): Promise<any> {
      if (sql.startsWith("INSERT INTO medicine_stock_transactions")) throw noTableError("medicine_stock_transactions");
      return super.query(sql, values);
    }
  }
  const db = new MissingTransactionsDb();
  const { accessToken } = await login(db);
  const response = await worker.fetch(addMedicine(accessToken, {
    ...basePayload,
    stock: { enabled: true, initialQuantity: 30, unit: "TABLET", quantityPerDose: 1 }
  }), env(db));
  assert.equal(response.status, 503);
  const body = await response.json() as any;
  assert.match(body.message, /migration/i);
  assert.ok(db.rollbacks > 0, "must rollback: no partial records");
  assert.equal(db.commits, 0, "must not commit when tracking tables are missing");
});

test("tracking enabled + medicine_refill_reminders missing: 503 and rollback", async () => {
  class MissingRemindersDb extends BaseDb {
    override async query(sql: string, values: unknown[] = []): Promise<any> {
      if (sql.startsWith("SELECT id FROM medicine_refill_reminders")) throw noTableError("medicine_refill_reminders");
      return super.query(sql, values);
    }
  }
  const db = new MissingRemindersDb();
  const { accessToken } = await login(db);
  const response = await worker.fetch(addMedicine(accessToken, {
    ...basePayload,
    stock: { enabled: true, initialQuantity: 30, unit: "TABLET", quantityPerDose: 1 }
  }), env(db));
  assert.equal(response.status, 503);
  const body = await response.json() as any;
  assert.match(body.message, /migration/i);
  assert.ok(db.rollbacks > 0, "must rollback: no partial records");
});

test("invalid stock quantity (negative): 400 before any DB writes", async () => {
  const db = new BaseDb();
  const { accessToken } = await login(db);
  const loginCalls = db.calls.length;
  const response = await worker.fetch(addMedicine(accessToken, {
    ...basePayload,
    stock: { enabled: true, initialQuantity: -5, unit: "TABLET", quantityPerDose: 1 }
  }), env(db));
  assert.equal(response.status, 400);
  // No DB writes beyond auth
  assert.equal(db.calls.some(([sql]) => sql.startsWith("INSERT INTO medications")), false,
    "must not write to DB when validation fails");
});

test("incompatible unit (ML with tablet dosage): 400 before any DB writes", async () => {
  const db = new BaseDb();
  const { accessToken } = await login(db);
  const response = await worker.fetch(addMedicine(accessToken, {
    ...basePayload,
    stock: { enabled: true, initialQuantity: 30, unit: "ML", quantityPerDose: 1 }
  }), env(db));
  assert.equal(response.status, 400);
  assert.equal(db.calls.some(([sql]) => sql.startsWith("INSERT INTO medications")), false);
});

test("quantityPerDose missing for a scheduled time: 400 before any DB writes", async () => {
  const db = new BaseDb();
  const { accessToken } = await login(db);
  const response = await worker.fetch(addMedicine(accessToken, {
    ...basePayload,
    // stock.enabled=true but no quantityPerDose and no quantityByTime
    stock: { enabled: true, initialQuantity: 30, unit: "TABLET" }
  }), env(db));
  assert.equal(response.status, 400);
  assert.equal(db.calls.some(([sql]) => sql.startsWith("INSERT INTO medications")), false);
});

test("DB failure during tracking insert after medication insert: rollback, no partial records", async () => {
  class FailAfterMedDb extends BaseDb {
    override async query(sql: string, values: unknown[] = []): Promise<any> {
      if (sql.startsWith("INSERT INTO medicine_tracking")) throw new Error("Connection lost");
      return super.query(sql, values);
    }
  }
  const db = new FailAfterMedDb();
  const { accessToken } = await login(db);
  // This throws an unexpected error (not ER_NO_SUCH_TABLE), so the outer catch rolls back and rethrows → 500
  const response = await worker.fetch(addMedicine(accessToken, {
    ...basePayload,
    stock: { enabled: true, initialQuantity: 30, unit: "TABLET", quantityPerDose: 1 }
  }), env(db));
  // Generic DB failure returns 500
  assert.equal(response.status, 500);
  assert.ok(db.rollbacks > 0, "must rollback on unexpected DB error");
  assert.equal(db.commits, 0, "must not commit a partial write");
});

test("second add with tracking disabled proceeds to commit unaffected", async () => {
  const db = new BaseDb();
  const { accessToken } = await login(db);
  // First medicine with tracking
  await worker.fetch(addMedicine(accessToken, {
    ...basePayload,
    stock: { enabled: true, initialQuantity: 30, unit: "TABLET", quantityPerDose: 1 }
  }), env(db));
  const firstCommits = db.commits;
  // Second medicine without tracking
  const response = await worker.fetch(addMedicine(accessToken, {
    ...basePayload,
    name: "Second medicine"
  }), env(db));
  assert.equal(response.status, 200);
  assert.equal(db.commits, firstCommits + 1, "second add must commit successfully");
});
