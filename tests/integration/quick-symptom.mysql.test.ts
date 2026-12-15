import test from "node:test";
import assert from "node:assert/strict";
import { createConnection } from "mysql2/promise";
import bcrypt from "bcryptjs";
import worker from "../../cloudflare-worker/index.ts";
import { disposableMysqlConfig, disposableMysqlUrl } from "./safe-db.ts";

const url = disposableMysqlUrl();
const config = disposableMysqlConfig();

test("quick symptom saves and reads on the deployed no-default diary schema", { skip: !url }, async () => {
  assert.equal(config?.host, "127.0.0.1");
  assert.match(config?.database ?? "", /^dosebuddy_test_symptom_[0-9]{8}_[a-f0-9]{8}$/);
  const db = await createConnection({ ...config!, timezone: "Z", multipleStatements: true });
  try {
    const [[identity]]: any = await db.query("SELECT DATABASE() AS db,@@port AS port");
    assert.equal(identity.db, config!.database);
    assert.equal(Number(identity.port), 3306);
    const [[{ n }]]: any = await db.query("SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema=DATABASE()");
    assert.equal(Number(n), 0, "refusing fixtures unless the disposable schema is empty");

    // The Dec 7 verified production schema has required columns without defaults.
    await db.query(`CREATE TABLE users (id BIGINT PRIMARY KEY,name VARCHAR(100),email VARCHAR(255),password_hash VARCHAR(255),role VARCHAR(20),time_zone VARCHAR(64));
      CREATE TABLE medications (id BIGINT PRIMARY KEY,user_id BIGINT,name VARCHAR(255));
      CREATE TABLE symptom_entries (
        id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,created_at DATETIME(6) NOT NULL,
        duration_minutes INT NULL,medication_id BIGINT NULL,notes VARCHAR(2000) NULL,
        onset_at DATETIME(6) NOT NULL,possible_side_effect BIT(1) NOT NULL,
        resolved_at DATETIME(6) NULL,severity INT NOT NULL,status VARCHAR(16) NOT NULL,
        symptom VARCHAR(120) NOT NULL,time_zone VARCHAR(64) NOT NULL,
        updated_at DATETIME(6) NOT NULL,user_id BIGINT NOT NULL,
        INDEX idx_symptom_user_onset(user_id,onset_at));`);
    const hash = await bcrypt.hash("disposable-test-only", 10);
    await db.query("INSERT INTO users(id,name,email,password_hash,role,time_zone) VALUES (1,'Test patient','patient@example.test',?,'PATIENT','Asia/Kolkata'),(2,'Other patient','other@example.test',?,'PATIENT','UTC')", [hash, hash]);
    await db.query("INSERT INTO medications(id,user_id,name) VALUES (10,1,'Test medicine'),(20,2,'Other medicine')");
    const env = {
      JWT_SECRET: "disposable-quick-symptom-test-secret",
      TEST_DB_FACTORY: async () => createConnection({ ...config!, timezone: "Z", multipleStatements: false })
    } as any;
    const login = await worker.fetch(new Request("https://dosebuddy.test/api/auth/login", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "patient@example.test", password: "disposable-test-only" })
    }), env);
    assert.equal(login.status, 200);
    const { accessToken } = await login.json() as any;
    const headers = { authorization: `Bearer ${accessToken}`, "content-type": "application/json" };
    const payload = { symptom: "Synthetic test symptom", severity: 5,
      onsetAt: "2026-01-01T03:30:00.000Z", timeZone: "Asia/Kolkata", medicationId: 10,
      notes: "Synthetic test note" };
    const created = await worker.fetch(new Request("https://dosebuddy.test/api/quick-symptoms", {
      method: "POST", headers, body: JSON.stringify(payload)
    }), env);
    assert.equal(created.status, 201, await created.text());
    const [rows]: any = await db.query("SELECT symptom,severity,DATE_FORMAT(onset_at,'%Y-%m-%d %H:%i:%s') AS onset,status,possible_side_effect,created_at,updated_at,user_id FROM symptom_entries");
    assert.equal(rows.length, 1);
    assert.equal(rows[0].onset, "2026-01-01 03:30:00");
    assert.equal(rows[0].status, "ONGOING");
    assert.equal(rows[0].possible_side_effect[0], 0);
    assert.ok(rows[0].created_at && rows[0].updated_at);
    assert.equal(Number(rows[0].user_id), 1);
    const detail = await worker.fetch(new Request(`https://dosebuddy.test/api/quick-symptoms/${(await db.query("SELECT id FROM symptom_entries"))[0][0].id}`, { headers }), env);
    assert.equal(detail.status, 200);
    assert.equal((await detail.json() as any).notes, payload.notes);
    const symptomId = (await db.query("SELECT id FROM symptom_entries"))[0][0].id;
    const revised = { ...payload, symptom: "Updated test symptom", severity: 7, notes: "Updated synthetic note", medicationId: null };
    const edited = await worker.fetch(new Request(`https://dosebuddy.test/api/quick-symptoms/${symptomId}`, {
      method: "PUT", headers, body: JSON.stringify(revised)
    }), env);
    assert.equal(edited.status, 200, await edited.text());
    const [[updatedRow]]: any = await db.query("SELECT symptom,severity,notes,medication_id FROM symptom_entries WHERE id=?", [symptomId]);
    assert.equal(updatedRow.symptom, revised.symptom);
    assert.equal(updatedRow.severity, 7);
    assert.equal(updatedRow.notes, revised.notes);
    assert.equal(updatedRow.medication_id, null);
    const foreignEdit = await worker.fetch(new Request(`https://dosebuddy.test/api/quick-symptoms/${symptomId}`, {
      method: "PUT", headers, body: JSON.stringify({ ...revised, medicationId: 20 })
    }), env);
    assert.equal(foreignEdit.status, 400);
    await db.query("INSERT INTO symptom_entries(user_id,symptom,severity,onset_at,time_zone,notes,possible_side_effect,status,created_at,updated_at) VALUES(2,'Other patient symptom',3,UTC_TIMESTAMP(6),'UTC',NULL,0,'ONGOING',UTC_TIMESTAMP(6),UTC_TIMESTAMP(6))");
    const [[foreignRow]]: any = await db.query("SELECT id FROM symptom_entries WHERE user_id=2");
    assert.equal((await worker.fetch(new Request(`https://dosebuddy.test/api/quick-symptoms/${foreignRow.id}`, { method: "DELETE", headers }), env)).status, 404);
    assert.equal((await worker.fetch(new Request(`https://dosebuddy.test/api/quick-symptoms/${foreignRow.id}`, { method: "PUT", headers, body: JSON.stringify(revised) }), env)).status, 404);
    assert.equal((await worker.fetch(new Request(`https://dosebuddy.test/api/quick-symptoms/${symptomId}`, { method: "DELETE", headers }), env)).status, 200);
    assert.equal((await worker.fetch(new Request(`https://dosebuddy.test/api/quick-symptoms/${symptomId}`, { headers }), env)).status, 404);
    const foreignMedicine = await worker.fetch(new Request("https://dosebuddy.test/api/quick-symptoms", {
      method: "POST", headers, body: JSON.stringify({ ...payload, medicationId: 20 })
    }), env);
    assert.equal(foreignMedicine.status, 400);
    const [[{ count }]]: any = await db.query("SELECT COUNT(*) AS count FROM symptom_entries");
    assert.equal(Number(count), 1, "another patient's record remains after owned deletion");
  } finally { await db.end(); }
});
