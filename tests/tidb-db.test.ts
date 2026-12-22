import assert from "node:assert/strict";
import test from "node:test";
import { createTidbDb } from "../cloudflare-worker/tidb-db.ts";
import { transact } from "../cloudflare-worker/dose-occurrences.ts";

const url = "mysql://test-user:test-password@gateway01.ap-northeast-1.prod.aws.tidbcloud.com:4000/dosebuddy";

test("TiDB adapter retains mysql2 rows, write counts, and transaction boundaries", async () => {
  const statements: string[] = [];
  const fetcher = async (_input: string, init?: { body: string }) => {
    const { query } = JSON.parse(init!.body);
    statements.push(query);
    const selected = query.startsWith("SELECT");
    const body = selected
      ? { types: [{ name: "id", type: "BIGINT" }, { name: "created_at", type: "DATETIME" }], rows: [["7", "2026-12-21 10:00:00"]] }
      : { types: [], rows: [], rowsAffected: 1, sLastInsertID: "42" };
    return {
      ok: true, status: 200, statusText: "OK",
      headers: { get: () => "test-session" },
      json: async () => body, text: async () => JSON.stringify(body)
    };
  };
  const db = createTidbDb(url, fetcher as any);
  const [rows] = await db.query("SELECT id,created_at FROM users WHERE id=?", [7]);
  assert.equal(rows[0].id, 7);
  assert.equal(rows[0].created_at.toISOString(), "2026-12-21T10:00:00.000Z");
  await db.beginTransaction();
  const [insert] = await db.query("INSERT INTO users(id) VALUES (?)", [7]);
  assert.deepEqual(insert, { affectedRows: 1, insertId: 42 });
  await db.commit();
  await db.end();
  assert.deepEqual(statements, [
    "SELECT id,created_at FROM users WHERE id=7",
    "BEGIN",
    "INSERT INTO users(id) VALUES (7)",
    "COMMIT"
  ]);
});

test("TiDB adapter rejects a stale database target without opening a connection", () => {
  assert.throws(() => createTidbDb(url.replace("/dosebuddy", "/wrongdb")), /DATABASE_URL is not configured/);
  const disposable = url.replace("/dosebuddy", "/dosebuddy_tidb_smoke_1234abcd");
  assert.throws(() => createTidbDb(disposable), /DATABASE_URL is not configured/);
  assert.doesNotThrow(() => createTidbDb(disposable, undefined, "dosebuddy_tidb_smoke_1234abcd"));
  assert.throws(() => createTidbDb(""), /DATABASE_URL is not configured/);
});

test("TiDB adapter translates duplicate key errors for existing auth routes", async () => {
  const fetcher = async () => ({
    ok: false, status: 400, statusText: "Bad Request",
    headers: { get: () => "test-session" },
    json: async () => ({ message: "Duplicate entry", code: "1062" }),
    text: async () => ""
  });
  const db = createTidbDb(url, fetcher as any);
  await assert.rejects(db.query("INSERT INTO users(id) VALUES (?)", [1]),
    (error: any) => error.code === "ER_DUP_ENTRY" && error.errno === 1062);
});

for (const [number, name] of [[1205, "ER_LOCK_WAIT_TIMEOUT"], [1213, "ER_LOCK_DEADLOCK"]] as const) {
  test(`TiDB adapter translates retryable database error ${number}`, async () => {
    const fetcher = async () => ({
      ok: false, status: 400, statusText: "Bad Request",
      headers: { get: () => "test-session" },
      json: async () => ({ message: "Transaction conflict", code: String(number) }),
      text: async () => ""
    });
    await assert.rejects(createTidbDb(url, fetcher as any).query("SELECT 1"),
      (error: any) => error.code === name && error.errno === number);
  });
}

test("TiDB HTTP wrapper code is translated only for an identified duplicate key", async () => {
  const fetcher = async (_input: string, init?: { body: string }) => ({
    ok: false, status: 400, statusText: "Bad Request", headers: { get: () => "test-session" },
    json: async () => ({ code: "61100002", message: init?.body?.includes("SELECT 2") ?
      "SQL execution failed" : "Duplicate entry for key users.email" }),
    text: async () => ""
  });
  const db = createTidbDb(url, fetcher as any);
  await assert.rejects(db.query("SELECT 1"), (error: any) => error.code === "ER_DUP_ENTRY" && error.errno === 1062);
  await assert.rejects(db.query("SELECT 2"), (error: any) => error.code !== "ER_DUP_ENTRY" && error.errno === undefined);
});

test("dose transaction retries a translated TiDB deadlock", async () => {
  let reads = 0;
  const fetcher = async (_input: string, init?: { body: string }) => {
    const { query } = JSON.parse(init!.body);
    const deadlocked = query.startsWith("SELECT") && ++reads === 1;
    const body = deadlocked ? { message: "Deadlock", code: "1213" } :
      query.startsWith("SELECT") ? { types: [{ name: "value", type: "BIGINT" }], rows: [["1"]] } :
      { types: [], rows: [], rowsAffected: 0 };
    return { ok: !deadlocked, status: deadlocked ? 400 : 200, statusText: "OK",
      headers: { get: () => "test-session" }, json: async () => body, text: async () => JSON.stringify(body) };
  };
  const db = createTidbDb(url, fetcher as any);
  const rows = await transact(db, async () => (await db.query("SELECT 1 AS value"))[0]);
  assert.equal(rows[0].value, 1);
  assert.equal(reads, 2);
  await db.end();
});
