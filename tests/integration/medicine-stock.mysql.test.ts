import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createConnection } from "mysql2/promise";
import { disposableMysqlConfig, disposableMysqlUrl } from "./safe-db.ts";
import { changeStock, deductTakenStock, dueRefillReminders, insertTracking } from "../../cloudflare-worker/medicine-stock.ts";

const url = disposableMysqlUrl();
const config = disposableMysqlConfig();

test("stock migration repeats and dose/refill/reminder state is durable", { skip: !url }, async () => {
  assert.equal(config?.host, "127.0.0.1");
  assert.match(config?.database ?? "", /^dosebuddy_test_stock_[0-9]{8}_[a-f0-9]{8}$/);
  const db = await createConnection({ ...config!, multipleStatements: true });
  let created = false;
  try {
    const [[identity]]: any = await db.query("SELECT DATABASE() AS db, @@port AS port");
    assert.equal(identity.db, config!.database);
    assert.equal(Number(identity.port), 3306);
    const [[{ n }]]: any = await db.query("SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema=DATABASE()");
    assert.equal(Number(n), 0, "refusing fixtures unless the disposable schema is empty");
    created = true;
    await db.query(`CREATE TABLE users (id BIGINT PRIMARY KEY);
      CREATE TABLE medications (id BIGINT PRIMARY KEY,user_id BIGINT NOT NULL,name VARCHAR(255),dosage VARCHAR(255),instructions TEXT,start_date DATE,end_date DATE,active TINYINT NOT NULL DEFAULT 1);
      CREATE TABLE medication_times (id BIGINT PRIMARY KEY AUTO_INCREMENT,medication_id BIGINT NOT NULL,time_of_day TIME NOT NULL);
      CREATE TABLE dose_occurrences (id BIGINT PRIMARY KEY,medication_id BIGINT,user_id BIGINT);`);
    const migration = await readFile(new URL("../../scripts/migration/medicine-stock.sql", import.meta.url), "utf8");
    await db.query(migration);
    await db.query(migration);
    const [tables]: any = await db.query("SELECT table_name FROM information_schema.tables WHERE table_schema=DATABASE() AND table_name LIKE 'medicine_%'");
    assert.equal(tables.length, 3);
    const [fks]: any = await db.query("SELECT TABLE_NAME AS table_name,CONSTRAINT_NAME AS constraint_name,DELETE_RULE AS delete_rule FROM information_schema.referential_constraints WHERE constraint_schema=DATABASE() AND table_name LIKE 'medicine_%'");
    assert.equal(fks.length, 7);
    assert.equal(fks.find((fk: any) => fk.constraint_name === "fk_medicine_stock_occurrence")?.delete_rule, "SET NULL");
    await db.query("INSERT INTO users(id) VALUES (1),(2)");
    await db.query("INSERT INTO medications(id,user_id,name,dosage,start_date,end_date) VALUES (10,1,'Test tablet','1 tablet','2026-12-01','2026-12-30')");
    await db.query("INSERT INTO medication_times(medication_id,time_of_day) VALUES (10,'09:00'),(10,'21:00')");
    await db.query("INSERT INTO dose_occurrences(id,medication_id,user_id) VALUES (99,10,1)");
    await insertTracking(db, 1, 10, { enabled: true, initialQuantity: 20, unit: "TABLET", quantityPerDose: 1,
      quantityByTime: null, lowThreshold: null, courseStartDate: "2026-12-01", courseEndDate: "2026-12-30",
      durationDays: 30, refillInstructions: null });
    assert.equal(await deductTakenStock(db, 1, 10, 99, "09:00"), true);
    assert.equal(await deductTakenStock(db, 1, 10, 99, "09:00"), false);
    const [[balance]]: any = await db.query("SELECT quantity FROM medicine_tracking WHERE medication_id=10");
    assert.equal(Number(balance.quantity), 19);
    const early = await dueRefillReminders(db, 1, "Asia/Kolkata", new Date("2026-12-22T05:00:00Z"));
    assert.equal(early.length, 0);
    const beforeNine = await dueRefillReminders(db, 1, "Asia/Kolkata", new Date("2026-12-23T03:29:00Z"));
    assert.equal(beforeNine.length, 0);
    const due = await dueRefillReminders(db, 1, "Asia/Kolkata", new Date("2026-12-23T03:30:00Z"));
    assert.equal(due.length, 1);
    assert.equal(due[0].reason, "COURSE");
    const repeat = await dueRefillReminders(db, 1, "Asia/Kolkata", new Date("2026-12-23T05:00:00Z"));
    assert.equal(repeat[0].id, due[0].id);
    await db.query("UPDATE medicine_refill_reminders SET dismissed_at=UTC_TIMESTAMP(3) WHERE id=? AND user_id=1", [due[0].id]);
    assert.equal((await dueRefillReminders(db, 1, "Asia/Kolkata", new Date("2026-12-23T05:00:00Z"))).length, 0);
    assert.deepEqual(await changeStock(db, { userId: 1, medicationId: 10, kind: "REFILL", amount: 10, unit: "TABLET",
      localDate: "2026-12-23", reason: null, idempotencyKey: "test-refill-001" }), { quantity: 29, duplicate: false });
    assert.deepEqual(await changeStock(db, { userId: 1, medicationId: 10, kind: "REFILL", amount: 10, unit: "TABLET",
      localDate: "2026-12-23", reason: null, idempotencyKey: "test-refill-001" }), { quantity: 29, duplicate: true });
    const [[transactionCount]]: any = await db.query("SELECT COUNT(*) AS n FROM medicine_stock_transactions WHERE medication_id=10 AND kind='REFILL'");
    assert.equal(Number(transactionCount.n), 1);
    assert.equal((await dueRefillReminders(db, 1, "Asia/Kolkata", new Date("2026-12-23T05:00:00Z"))).length, 0,
      "refill must not recreate the identical dismissed course reminder");
    await assert.rejects(() => changeStock(db, { userId: 2, medicationId: 10, kind: "REFILL", amount: 1, unit: "TABLET",
      localDate: "2026-12-23", reason: null, idempotencyKey: "cross-user-001" }), /not enabled/);
    await db.query("DELETE FROM dose_occurrences WHERE id=99");
    const [[doseEvent]]: any = await db.query("SELECT occurrence_id FROM medicine_stock_transactions WHERE medication_id=10 AND kind='DOSE'");
    assert.equal(doseEvent.occurrence_id, null);
    await db.query("DELETE FROM medications WHERE id=10");
    const [[left]]: any = await db.query("SELECT COUNT(*) AS n FROM medicine_stock_transactions");
    assert.equal(Number(left.n), 0);
  } finally {
    if (created) await db.query("SET FOREIGN_KEY_CHECKS=0; DROP TABLE IF EXISTS medicine_refill_reminders,medicine_stock_transactions,medicine_tracking,dose_occurrences,medication_times,medications,users; SET FOREIGN_KEY_CHECKS=1");
    await db.end();
  }
});
