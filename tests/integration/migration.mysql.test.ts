import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createConnection } from "mysql2/promise";
import bcrypt from "bcryptjs";
import { occurrenceIsCurrent } from "../../cloudflare-worker/notification-delivery.ts";
import { claimMissedPush, finishMissedPush } from "../../cloudflare-worker/missed-notifications.ts";
import worker from "../../cloudflare-worker/index.ts";
import { markOccurrenceMissed, markOccurrenceTaken } from "../../cloudflare-worker/dose-occurrences.ts";
import { canonicalTimeZone } from "../../cloudflare-worker/scheduling.ts";
import { resolveLocalOccurrence, zonedParts } from "../../cloudflare-worker/scheduling.ts";
import { disposableMysqlConfig, disposableMysqlUrl } from "./safe-db.ts";
import { webPushFixture } from "../web-push-fixture.ts";

const url = disposableMysqlUrl();
const mysqlConfig = disposableMysqlConfig();

function dateOffset(days: number): string {
  const date = new Date();
  date.setUTCDate(date.getUTCDate() + days);
  return zonedParts(date, "Asia/Kolkata").date;
}

test("notification migration converges twice from the legacy ledger", { skip: !url }, async () => {
  const db = await createConnection({ ...mysqlConfig!, timezone: "Z", multipleStatements: true });
  const migration = await readFile(new URL("../../database-migrations.sql", import.meta.url), "utf8");
  const missedMigration = await readFile(new URL("../../scripts/migration/missed-dose-notifications.sql", import.meta.url), "utf8");
  const inAppMigration = await readFile(new URL("../../scripts/migration/in-app-notification-reliability.sql", import.meta.url), "utf8");
  const streakMigration = await readFile(new URL("../../scripts/migration/streak-history.sql", import.meta.url), "utf8");
  try {
    // This fixture drops its own tables in finally. Never let an integration
    // run erase pre-existing data, even when the URL allowlist was satisfied.
    const [preexistingTables]: any = await db.query("SHOW TABLES");
    assert.equal(preexistingTables.length, 0, "Refusing destructive fixture: the configured disposable test schema must be empty before this test");
    await db.query(`
      CREATE TABLE users (id BIGINT PRIMARY KEY, name VARCHAR(50), email VARCHAR(255) NOT NULL UNIQUE, password_hash VARCHAR(255) NOT NULL, role VARCHAR(32) NOT NULL, accepted_terms TINYINT NOT NULL DEFAULT 1, created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP);
      CREATE TABLE medications (id BIGINT PRIMARY KEY AUTO_INCREMENT, user_id BIGINT NOT NULL, name VARCHAR(255) NOT NULL, dosage VARCHAR(255) NOT NULL, instructions TEXT NULL, start_date DATE NOT NULL, end_date DATE NOT NULL);
      CREATE TABLE medication_times (id BIGINT PRIMARY KEY AUTO_INCREMENT, medication_id BIGINT NOT NULL, time_of_day TIME NOT NULL);
      CREATE TABLE activities (id BIGINT PRIMARY KEY AUTO_INCREMENT, user_id BIGINT NOT NULL, type VARCHAR(64) NOT NULL, message TEXT NOT NULL, related_entity_type VARCHAR(64) NOT NULL, related_entity_id BIGINT NOT NULL, created_at DATETIME NOT NULL);
      -- These are part of the legacy application schema and are prerequisites
      -- for the canonical migration's composite-index section.
      CREATE TABLE vital_records (id BIGINT PRIMARY KEY AUTO_INCREMENT, user_id BIGINT NOT NULL, recorded_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP);
      CREATE TABLE bmi_records (id BIGINT PRIMARY KEY AUTO_INCREMENT, user_id BIGINT NOT NULL, created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP);
      CREATE TABLE dose_occurrences (
        id BIGINT PRIMARY KEY AUTO_INCREMENT, medication_id INT NOT NULL, user_id INT NOT NULL, schedule_version BIGINT NOT NULL,
        local_date DATE NOT NULL, local_time TIME NOT NULL, scheduled_at_utc DATETIME(3) NOT NULL, state VARCHAR(16) NOT NULL DEFAULT 'PENDING',
        created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3), updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3)
      );
      CREATE TABLE intake_logs (id BIGINT PRIMARY KEY AUTO_INCREMENT, marker_user_id BIGINT, medication_id BIGINT, date DATE, time TIME, status VARCHAR(16), scheduled_time DATETIME, taken_time DATETIME, missed_time DATETIME, email_reminder_sent BOOLEAN DEFAULT FALSE, created_at DATETIME, updated_at DATETIME);
      CREATE TABLE push_subscriptions (id INT PRIMARY KEY AUTO_INCREMENT, user_id INT NOT NULL, endpoint TEXT NOT NULL, subscription_data TEXT NOT NULL, active BOOLEAN, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP);
      CREATE TABLE push_delivery_attempts (
        id BIGINT PRIMARY KEY AUTO_INCREMENT,event_id VARCHAR(191) NOT NULL,user_id INT NOT NULL,subscription_id INT NOT NULL,medication_id INT NULL,
        event_created_at DATETIME(3) NULL,scheduled_at DATETIME(3) NULL,attempted_at DATETIME(3) NOT NULL,
        provider_status SMALLINT NULL,outcome VARCHAR(32) NOT NULL,processing_lag_ms INT NOT NULL,
        delivery_latency_ms INT NOT NULL,retry_count INT NOT NULL DEFAULT 0,error_category VARCHAR(100) NULL
      );
      -- Simulate an interrupted diary rollout: the core entry shape exists but
      -- optional columns, index, foreign keys, and constraints do not.
      CREATE TABLE symptom_entries (
        id BIGINT PRIMARY KEY AUTO_INCREMENT, user_id BIGINT NOT NULL, medication_id BIGINT NULL,
        symptom VARCHAR(120) NOT NULL, severity TINYINT NOT NULL, onset_at DATETIME(3) NOT NULL
      );
      INSERT INTO users (id,name,email,password_hash,role) VALUES (1,'fixture','fixture@example.test','${await bcrypt.hash("legacy-fixture-password", 10)}','PATIENT');
      INSERT INTO medications (id,user_id,name,dosage,instructions,start_date,end_date) VALUES (1,1,'Existing','1mg',NULL,'${dateOffset(-365)}','${dateOffset(365)}');
      INSERT INTO medication_times VALUES (1,1,'08:00:00');
      INSERT INTO push_subscriptions (id,user_id,endpoint,subscription_data,active) VALUES (1,1,'https://push.example/1','{}',1);
      INSERT INTO push_delivery_attempts (event_id,user_id,subscription_id,attempted_at,outcome,processing_lag_ms,delivery_latency_ms)
      VALUES ('duplicate',1,1,NOW(3),'old-success',0,0),('duplicate',1,1,NOW(3),'old-success',0,0);
    `);

    let legacyInsertError: any;
    try {
      await db.query(
        "INSERT INTO medications (user_id,name,dosage,instructions,start_date,end_date,active,schedule_version) VALUES (?,?,?,?,?,?,1,1)",
        [1, "signature probe", "1mg", null, "2026-10-12", "2026-10-12"]
      );
      assert.fail("legacy schema unexpectedly accepted notification columns");
    } catch (error) {
      legacyInsertError = error;
    }
    assert.equal(legacyInsertError?.code, "ER_BAD_FIELD_ERROR");
    assert.match(String(legacyInsertError?.message), /active/);

    const workerEnv = {
      JWT_SECRET: "legacy-fixture-secret",
      TEST_DB_FACTORY: () => createConnection({ ...mysqlConfig!, timezone: "Z" })
    };
    const login = await worker.fetch(new Request("https://dosebuddy.test/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "fixture@example.test", password: "legacy-fixture-password" })
    }), workerEnv as any);
    assert.equal(login.status, 200);
    const { accessToken } = await login.json() as any;
    const missingHistory = await worker.fetch(new Request("https://dosebuddy.test/api/notifications/missed", {
      headers: { authorization: `Bearer ${accessToken}` }
    }), workerEnv as any);
    assert.equal(missingHistory.status, 503, "a missing history table must be reported, not disguised as an empty result");
    assert.equal((await missingHistory.json() as any).message, "Missed notification history is not installed.");
    const save = (body: unknown) => worker.fetch(new Request("https://dosebuddy.test/api/medications/add", {
      method: "POST",
      headers: { authorization: `Bearer ${accessToken}`, "content-type": "application/json" },
      body: JSON.stringify(body)
    }), workerEnv as any);

    const fixtureStartDate = dateOffset(-1);
    const fixtureEndDate = dateOffset(30);
    assert.equal((await save({
      userId: 999, name: "test", dosage: "1231", instructions: "", startDate: fixtureStartDate, endDate: fixtureEndDate, times: ["19:07"]
    })).status, 200);
    assert.equal((await save({
      userId: 999, name: "Example (generic)", dosage: "10mg", instructions: "with food", startDate: fixtureStartDate, endDate: fixtureEndDate, times: ["08:00", "13:00", "18:00"]
    })).status, 200);
    const [legacyMeds]: any = await db.query("SELECT user_id,name,dosage,instructions,DATE_FORMAT(start_date,'%Y-%m-%d') AS start_date,DATE_FORMAT(end_date,'%Y-%m-%d') AS end_date FROM medications WHERE id > 1 ORDER BY id");
    assert.deepEqual(legacyMeds, [
      { user_id: 1, name: "test", dosage: "1231", instructions: "", start_date: fixtureStartDate, end_date: fixtureEndDate },
      { user_id: 1, name: "Example (generic)", dosage: "10mg", instructions: "with food", start_date: fixtureStartDate, end_date: fixtureEndDate }
    ]);
    const [legacyTimes]: any = await db.query("SELECT mt.time_of_day FROM medication_times mt JOIN medications m ON m.id=mt.medication_id WHERE m.id > 1 ORDER BY mt.medication_id,mt.id");
    assert.deepEqual(legacyTimes.map((row: any) => String(row.time_of_day).slice(0, 5)), ["19:07", "08:00", "13:00", "18:00"]);

    // Exercise the real authenticated mark endpoint and dashboard read against
    // a partially migrated legacy schema: users.time_zone and medication
    // scheduling columns are absent, dose_occurrences exists without optional
    // timestamps, and intake_logs has no occurrence_id. This reproduces the
    // production failure where Mark as Taken used to fail on occurrence_id.
    const [legacyLinkColumns]: any = await db.query("SELECT COLUMN_NAME FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='intake_logs' AND column_name='occurrence_id'");
    assert.deepEqual(legacyLinkColumns, [], "legacy fixture must exercise the missing intake_logs.occurrence_id fallback");
    const [[legacyMedicationId]]: any = await db.query("SELECT id FROM medications WHERE name='Example (generic)' ORDER BY id DESC LIMIT 1");
    const legacyMedId = Number(legacyMedicationId.id);
    const legacyNow = new Date();
    // This fixture has no users.time_zone column, so the Worker explicitly
    // interprets scheduled wall time as UTC. Keep the test slot in that zone.
    const legacySlot = zonedParts(new Date(legacyNow.getTime() - 30 * 60_000), "UTC");
    await db.query("INSERT INTO medication_times (medication_id,time_of_day) VALUES (?,?)", [legacyMedId, `${legacySlot.time}:00`]);
    const markLegacy = () => worker.fetch(new Request("https://dosebuddy.test/api/logs/mark", {
      method: "POST",
      headers: { authorization: `Bearer ${accessToken}`, "content-type": "application/json" },
      body: JSON.stringify({ userId: 999, medicationId: legacyMedId, date: legacySlot.date, time: legacySlot.time, status: "TAKEN" })
    }), workerEnv as any);
    const legacyMark = await markLegacy();
    assert.equal(legacyMark.status, 200);
    assert.equal((await legacyMark.json() as any).success, true);
    const [legacyTaken]: any = await db.query("SELECT status FROM intake_logs WHERE marker_user_id=1 AND medication_id=? AND date=? AND TIME_FORMAT(time,'%H:%i')=?", [legacyMedId, legacySlot.date, legacySlot.time]);
    assert.deepEqual(legacyTaken, [{ status: "TAKEN" }]);
    const [legacyOccurrenceState]: any = await db.query("SELECT state FROM dose_occurrences WHERE medication_id=? AND schedule_version=1 AND local_date=? AND TIME_FORMAT(local_time,'%H:%i')=?", [legacyMedId, legacySlot.date, legacySlot.time]);
    assert.deepEqual(legacyOccurrenceState, [{ state: "TAKEN" }], "the authoritative occurrence must persist TAKEN despite the missing optional intake link");
    const legacyReload = await worker.fetch(new Request(`https://dosebuddy.test/api/logs/today/1?date=${legacySlot.date}`, {
      headers: { authorization: `Bearer ${accessToken}` }
    }), workerEnv as any);
    assert.equal(legacyReload.status, 200);
    const legacyDoses = await legacyReload.json() as any[];
    assert.equal(legacyDoses.find((dose: any) => Number(dose.medicationId) === legacyMedId && dose.time === legacySlot.time)?.status, "TAKEN");
    assert.equal((await markLegacy()).status, 409, "a completed dose is terminal even on the legacy schema");
    const [legacyDuplicateCount]: any = await db.query("SELECT COUNT(*) AS count FROM intake_logs WHERE marker_user_id=1 AND medication_id=? AND date=? AND TIME_FORMAT(time,'%H:%i')=?", [legacyMedId, legacySlot.date, legacySlot.time]);
    assert.equal(Number(legacyDuplicateCount[0].count), 1, "repeated legacy mark requests must reuse one intake row");
    const [legacyOccurrenceCount]: any = await db.query("SELECT COUNT(*) AS count FROM dose_occurrences WHERE medication_id=? AND schedule_version=1 AND local_date=? AND TIME_FORMAT(local_time,'%H:%i')=?", [legacyMedId, legacySlot.date, legacySlot.time]);
    assert.equal(Number(legacyOccurrenceCount[0].count), 1, "repeated requests must reuse one occurrence even before the unique index exists");

    await db.query(migration);
    await db.query(migration);
    // Notification delivery now reads the recipient's saved account language.
    // The production schema already has this additive column.
    await db.query((await readFile(new URL("../../scripts/migration/account-language.sql", import.meta.url), "utf8"))
      .replace(/^--.*$/gm, "").trim());
    await db.query(missedMigration);
    await db.query(missedMigration);
    const partialHistory = await worker.fetch(new Request("https://dosebuddy.test/api/notifications/missed", {
      headers: { authorization: `Bearer ${accessToken}` }
    }), workerEnv as any);
    assert.equal(partialHistory.status, 503, "a missing newer notification column is a migration prerequisite, not a generic server error");
    assert.equal((await partialHistory.json() as any).message, "Missed notification migration is required.");
    await db.query(inAppMigration);
    const emptyHistory = await worker.fetch(new Request("https://dosebuddy.test/api/notifications/missed", {
      headers: { authorization: `Bearer ${accessToken}` }
    }), workerEnv as any);
    assert.equal(emptyHistory.status, 200, "an installed history table returns success even before any event exists");
    assert.deepEqual(await emptyHistory.json(), []);
    // Changing a patient's time zone archives existing doses. The newer
    // additive history store is therefore a prerequisite for that route.
    await db.query(streakMigration);
    await db.query(streakMigration);

    const [symptomColumns]: any = await db.query("SELECT COLUMN_NAME AS column_name FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='symptom_entries'");
    const symptomColumnNames = new Set(symptomColumns.map((row: any) => row.column_name));
    for (const column of ["medication_id", "duration_minutes", "time_zone", "notes", "possible_side_effect", "status", "resolved_at", "created_at", "updated_at"]) {
      assert.ok(symptomColumnNames.has(column), `partial symptom table must be repaired with ${column}`);
    }
    const [symptomIndexes]: any = await db.query("SELECT COUNT(DISTINCT INDEX_NAME) AS index_count FROM information_schema.statistics WHERE table_schema=DATABASE() AND table_name='symptom_entries' AND index_name='idx_symptom_user_onset'");
    assert.equal(Number(symptomIndexes[0].index_count), 1, "partial symptom table must receive its user/onset index once");
    const [symptomConstraints]: any = await db.query("SELECT CONSTRAINT_NAME AS constraint_name FROM information_schema.table_constraints WHERE constraint_schema=DATABASE() AND table_name='symptom_entries'");
    const symptomConstraintNames = new Set(symptomConstraints.map((row: any) => row.constraint_name));
    for (const name of ["fk_symptom_user", "fk_symptom_medication", "chk_symptom_severity", "chk_symptom_duration", "chk_symptom_status"]) {
      assert.ok(symptomConstraintNames.has(name), `partial symptom table must receive ${name}`);
    }
    await assert.rejects(
      db.query("INSERT INTO symptom_entries (user_id,symptom,severity,onset_at,time_zone,status) VALUES (1,'invalid severity',11,NOW(3),'UTC','ONGOING')"),
      /CONSTRAINT|check/i,
      "database severity constraint must reject direct invalid writes"
    );
    await db.query("INSERT INTO medications (id,user_id,name,dosage,instructions,start_date,end_date,active,schedule_version) VALUES (900,1,'Temporary diary medication','1mg',NULL,'2026-01-01','2026-12-31',1,1)");
    const [symptomInserted]: any = await db.query("INSERT INTO symptom_entries (user_id,medication_id,symptom,severity,onset_at,time_zone,status) VALUES (1,900,'headache',5,NOW(3),'UTC','ONGOING')");
    await db.query("DELETE FROM medications WHERE id=900");
    const [clearedMedication]: any = await db.query("SELECT medication_id FROM symptom_entries WHERE id=?", [symptomInserted.insertId]);
    assert.equal(clearedMedication[0].medication_id, null, "medication deletion must preserve the diary row and clear its association");

    // Reproduce the production 409 condition: the legacy users table had no
    // time_zone column. The migration must add it and the authenticated Worker
    // route must persist the selected IANA zone rather than masking the error.
    const [timeZoneColumns]: any = await db.query("SELECT COLUMN_NAME FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='users' AND column_name='time_zone'");
    assert.equal(timeZoneColumns.length, 1);
    const timeZoneResponse = await worker.fetch(new Request("https://dosebuddy.test/api/user/time-zone", {
      method: "PUT",
      headers: { authorization: `Bearer ${accessToken}`, "content-type": "application/json" },
      body: JSON.stringify({ timeZone: "Asia/Kolkata" })
    }), workerEnv as any);
    const expectedTimeZone = canonicalTimeZone("Asia/Kolkata");
    assert.equal(timeZoneResponse.status, 200);
    assert.equal((await timeZoneResponse.json() as any).timeZone, expectedTimeZone);
    const repeatedTimeZoneResponse = await worker.fetch(new Request("https://dosebuddy.test/api/user/time-zone", {
      method: "PUT",
      headers: { authorization: `Bearer ${accessToken}`, "content-type": "application/json" },
      body: JSON.stringify({ timeZone: "Asia/Kolkata" })
    }), workerEnv as any);
    assert.equal(repeatedTimeZoneResponse.status, 200);
    assert.equal((await repeatedTimeZoneResponse.json() as any).timeZone, expectedTimeZone);
    const readTimeZoneResponse = await worker.fetch(new Request("https://dosebuddy.test/api/user/time-zone", {
      headers: { authorization: `Bearer ${accessToken}` }
    }), workerEnv as any);
    assert.equal(readTimeZoneResponse.status, 200);
    assert.equal((await readTimeZoneResponse.json() as any).timeZone, expectedTimeZone);
    const [savedZones]: any = await db.query("SELECT time_zone FROM users WHERE id=1");
    assert.equal(savedZones[0].time_zone, expectedTimeZone);

    const [columns]: any = await db.query("SELECT COLUMN_NAME AS column_name,IS_NULLABLE AS is_nullable FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='push_delivery_attempts' AND column_name IN ('schedule_version','event_type')");
    assert.deepEqual(new Map(columns.map((row: any) => [row.column_name, row.is_nullable])), new Map([["event_type", "NO"], ["schedule_version", "NO"]]));
    const [foreignKeyTypes]: any = await db.query(`
      SELECT TABLE_NAME AS table_name,COLUMN_NAME AS column_name,COLUMN_TYPE AS column_type
      FROM information_schema.columns
      WHERE table_schema=DATABASE() AND (
        (TABLE_NAME='push_subscriptions' AND COLUMN_NAME='user_id') OR
        (TABLE_NAME='dose_occurrences' AND COLUMN_NAME IN ('medication_id','user_id')) OR
        (TABLE_NAME='push_delivery_attempts' AND COLUMN_NAME IN ('medication_id','user_id'))
      )
    `);
    for (const row of foreignKeyTypes) assert.equal(row.column_type, "bigint", `${row.table_name}.${row.column_name} must match the existing BIGINT ids`);
    const [occurrenceColumns]: any = await db.query("SELECT COLUMN_NAME AS column_name,IS_NULLABLE AS is_nullable FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='dose_occurrences' AND column_name IN ('taken_at','missed_at')");
    assert.deepEqual(new Map(occurrenceColumns.map((row: any) => [row.column_name, row.is_nullable])), new Map([["missed_at", "YES"], ["taken_at", "YES"]]));
    const [intakeOccurrenceColumns]: any = await db.query("SELECT COLUMN_NAME AS column_name,IS_NULLABLE AS is_nullable FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='intake_logs' AND column_name='occurrence_id'");
    assert.deepEqual(intakeOccurrenceColumns, [{ column_name: "occurrence_id", is_nullable: "YES" }]);
    const [inserted]: any = await db.query("INSERT INTO dose_occurrences (medication_id,user_id,schedule_version,local_date,local_time,scheduled_at_utc,state) VALUES (1,1,1,'2026-06-01','08:00:00','2026-06-01 08:00:00.000','PENDING')");
    await db.query("UPDATE dose_occurrences SET snooze_until=LEAST(?,DATE_ADD(scheduled_at_utc, INTERVAL 60 MINUTE)) WHERE id=?",
      ["2026-06-01 10:00:00.000", inserted.insertId]);
    const [[capped]]: any = await db.query("SELECT DATE_FORMAT(snooze_until,'%Y-%m-%d %H:%i:%s') AS until_text FROM dose_occurrences WHERE id=?", [inserted.insertId]);
    assert.equal(capped.until_text, "2026-06-01 09:00:00", "snooze must stop at the original one-hour deadline");
    assert.equal(await markOccurrenceMissed(db as any, inserted.insertId), true);
    const [missed]: any = await db.query("SELECT state,taken_at,missed_at,snooze_until FROM dose_occurrences WHERE id=?", [inserted.insertId]);
    assert.equal(missed[0].state, "MISSED");
    assert.equal(missed[0].taken_at, null);
    assert.notEqual(missed[0].missed_at, null);
    assert.equal(missed[0].snooze_until, null, "a MISSED dose must not retain an actionable snooze");
    assert.equal(await markOccurrenceTaken(db as any, inserted.insertId), false, "MISSED is terminal");
    const [taken]: any = await db.query("SELECT state,taken_at,missed_at FROM dose_occurrences WHERE id=?", [inserted.insertId]);
    assert.equal(taken[0].state, "MISSED");
    assert.equal(taken[0].taken_at, null);
    assert.notEqual(taken[0].missed_at, null);
    const [constraints]: any = await db.query("SELECT TABLE_NAME AS table_name,CONSTRAINT_NAME AS constraint_name FROM information_schema.table_constraints WHERE constraint_schema=DATABASE() AND TABLE_NAME IN ('push_subscriptions','dose_occurrences','push_delivery_attempts','intake_logs')");
    const names = new Set(constraints.map((row: any) => `${row.table_name}.${row.constraint_name}`));
    for (const key of [
      "push_delivery_attempts.uq_delivery_event_subscription",
      "push_delivery_attempts.fk_delivery_occurrence",
      "push_delivery_attempts.fk_delivery_medication",
      "push_delivery_attempts.fk_delivery_user",
      "push_delivery_attempts.fk_delivery_subscription",
      "push_subscriptions.fk_push_subscriptions_user",
      "dose_occurrences.fk_occurrence_medication",
      "dose_occurrences.fk_occurrence_user",
      "intake_logs.fk_intake_logs_occurrence"
    ]) assert.ok(names.has(key), key);
    const [intakeIndexes]: any = await db.query("SELECT NON_UNIQUE AS non_unique FROM information_schema.statistics WHERE table_schema=DATABASE() AND table_name='intake_logs' AND index_name='uq_intake_logs_occurrence'");
    assert.ok(intakeIndexes.length > 0 && intakeIndexes.every((row: any) => Number(row.non_unique) === 0), "intake occurrence link must be unique for idempotent history writes");
    const [occurrenceIndexes]: any = await db.query("SELECT NON_UNIQUE AS non_unique FROM information_schema.statistics WHERE table_schema=DATABASE() AND table_name='dose_occurrences' AND index_name='uq_dose_occurrence_schedule'");
    assert.ok(occurrenceIndexes.length > 0 && occurrenceIndexes.every((row: any) => Number(row.non_unique) === 0), "dose occurrence schedule identity must be unique");

    // Verify a terminal MISSED occurrence cannot be corrected to TAKEN by a
    // direct Worker request, including a repeated request after refresh.
    const correctionSlot = zonedParts(new Date(Date.now() - 20 * 60_000), expectedTimeZone!);
    const correctionAt = resolveLocalOccurrence(correctionSlot.date, correctionSlot.time, expectedTimeZone!);
    await db.query("INSERT INTO medication_times (medication_id,time_of_day) VALUES (?,?)", [legacyMedId, `${correctionSlot.time}:00`]);
    const [correctionOccurrence]: any = await db.query(
      "INSERT INTO dose_occurrences (medication_id,user_id,schedule_version,local_date,local_time,scheduled_at_utc,state,missed_at) VALUES (?,1,1,?,?,?,'MISSED',NOW(3))",
      [legacyMedId, correctionSlot.date, `${correctionSlot.time}:00`, correctionAt.toISOString().slice(0, 23).replace("T", " ")]
    );
    const markLateTaken = () => worker.fetch(new Request("https://dosebuddy.test/api/logs/mark", {
      method: "POST",
      headers: { authorization: `Bearer ${accessToken}`, "content-type": "application/json" },
      body: JSON.stringify({ userId: 999, medicationId: legacyMedId, date: correctionSlot.date, time: correctionSlot.time, status: "TAKEN" })
    }), workerEnv as any);
    const lateMark = await markLateTaken();
    assert.equal(lateMark.status, 409);
    const [corrected]: any = await db.query("SELECT state,taken_at,missed_at FROM dose_occurrences WHERE id=?", [correctionOccurrence.insertId]);
    assert.equal(corrected[0].state, "MISSED");
    assert.equal(corrected[0].taken_at, null);
    assert.notEqual(corrected[0].missed_at, null);
    assert.equal((await markLateTaken()).status, 409);
    const [correctionLogs]: any = await db.query("SELECT status,occurrence_id FROM intake_logs WHERE occurrence_id=?", [correctionOccurrence.insertId]);
    assert.deepEqual(correctionLogs, [], "rejected update must not write an intake row");
    const modernReload = await worker.fetch(new Request(`https://dosebuddy.test/api/logs/today/1?date=${correctionSlot.date}`, {
      headers: { authorization: `Bearer ${accessToken}` }
    }), workerEnv as any);
    assert.equal(modernReload.status, 200);
    const modernDoses = await modernReload.json() as any[];
    assert.equal(modernDoses.find((dose: any) => Number(dose.medicationId) === legacyMedId && dose.time === correctionSlot.time)?.status, "MISSED");

    // Exercise the production scheduler and real Web Push crypto against MySQL.
    // The provider is intercepted locally, so this proves transition/ledger and
    // provider-response handling, not receipt by a browser or push service.
    const push = await webPushFixture();
    await db.query("UPDATE push_subscriptions SET endpoint=?,subscription_data=?,active=1 WHERE id=1", [push.subscription.endpoint, JSON.stringify(push.subscription)]);
    const schedulerNow = new Date();
    const localSlot = zonedParts(new Date(schedulerNow.getTime() - 63 * 60_000), expectedTimeZone!);
    const scheduledAt = resolveLocalOccurrence(localSlot.date, localSlot.time, expectedTimeZone!);
    await db.query("INSERT INTO medication_times (medication_id,time_of_day) VALUES (1,?)", [`${localSlot.time}:00`]);
    const [scheduledOccurrence]: any = await db.query(
      "INSERT INTO dose_occurrences (medication_id,user_id,schedule_version,local_date,local_time,scheduled_at_utc,state) VALUES (1,1,1,?,?,?,'PENDING')",
      [localSlot.date, `${localSlot.time}:00`, scheduledAt.toISOString().slice(0, 23).replace("T", " ")]
    );
    const [[storedOccurrence]]: any = await db.query("SELECT scheduled_at_utc FROM dose_occurrences WHERE id=?", [scheduledOccurrence.insertId]);
    assert.ok(Math.abs(storedOccurrence.scheduled_at_utc.getTime() - scheduledAt.getTime()) < 1_000,
      "test connection must decode UTC dose timestamps the same way as the TiDB driver");
    const schedulerEnv = { ...workerEnv, ...push.env } as any;
    const originalFetch = globalThis.fetch;
    const mutableWorker: any = worker;
    const originalSendDoseNotification = mutableWorker.sendDoseNotification;
    let dispatchingOccurrenceId: number | null = null;
    mutableWorker.sendDoseNotification = async function (sendEnv: any, sendDb: any, dose: any) {
      dispatchingOccurrenceId = Number(dose.occurrence_id);
      try { return await originalSendDoseNotification.call(this, sendEnv, sendDb, dose); }
      finally { dispatchingOccurrenceId = null; }
    };
    const providerResponses = [503, 201];
    let targetProviderCalls = 0;
    globalThis.fetch = async () => {
      if (dispatchingOccurrenceId !== Number(scheduledOccurrence.insertId)) {
        // Today's-data reconciliation may have queued other missed doses. Their
        // recovery is valid, but must not count as a retry of this test dose.
        return new Response(null, { status: 201 });
      }
      const checkDb = await createConnection({ ...mysqlConfig!, timezone: "Z" });
      try {
        const [committed]: any = await checkDb.query("SELECT state FROM dose_occurrences WHERE id=?", [scheduledOccurrence.insertId]);
        assert.equal(committed[0]?.state, "MISSED", "provider dispatch must occur after the MISSED commit");
      } finally { await checkDb.end(); }
      const status = providerResponses[Math.min(targetProviderCalls, providerResponses.length - 1)];
      targetProviderCalls++;
      return new Response(null, { status });
    };
    try {
      await worker.processMissedDoses(schedulerEnv, schedulerNow);
      const [firstAttempt]: any = await db.query("SELECT outcome,provider_status,retry_count FROM push_delivery_attempts WHERE occurrence_id=? AND event_type='MISSED'", [scheduledOccurrence.insertId]);
      if (firstAttempt.length !== 1) {
        const [[occurrence]]: any = await db.query("SELECT state FROM dose_occurrences WHERE id=?", [scheduledOccurrence.insertId]);
        const [[history]]: any = await db.query("SELECT COUNT(*) AS rows_created,MAX(push_outcome) AS outcome FROM missed_notifications WHERE occurrence_id=?", [scheduledOccurrence.insertId]);
        const [[subscription]]: any = await db.query("SELECT active FROM push_subscriptions WHERE id=1");
        console.log(`LOCAL_MISSED_DIAGNOSTIC state=${occurrence?.state || 'none'} history=${Number(history?.rows_created || 0)} history_outcome=${history?.outcome || 'none'} subscription_active=${Number(subscription?.active || 0)} provider_calls=${targetProviderCalls}`);
      }
      assert.deepEqual(firstAttempt, [{ outcome: "RETRY", provider_status: 503, retry_count: 1 }]);
      await db.query("UPDATE push_delivery_attempts SET next_attempt_at=DATE_SUB(NOW(3),INTERVAL 1 SECOND) WHERE occurrence_id=? AND event_type='MISSED'", [scheduledOccurrence.insertId]);
      await db.query("UPDATE missed_notifications SET push_next_attempt_at=DATE_SUB(UTC_TIMESTAMP(3),INTERVAL 1 SECOND) WHERE occurrence_id=?", [scheduledOccurrence.insertId]);
      await worker.processMissedDoses(schedulerEnv, new Date(schedulerNow.getTime() + 60_000));
      await worker.processMissedDoses(schedulerEnv, new Date(schedulerNow.getTime() + 120_000));
      const [finalAttempts]: any = await db.query("SELECT outcome,provider_status,retry_count FROM push_delivery_attempts WHERE occurrence_id=? AND event_type='MISSED'", [scheduledOccurrence.insertId]);
      assert.deepEqual(finalAttempts, [{ outcome: "SENT", provider_status: 201, retry_count: 1 }]);
      assert.equal(targetProviderCalls, 2, "retry must reuse the logical ledger entry and duplicate scheduler runs must not dispatch this dose again");
      const [noticeRows]: any = await db.query("SELECT id,user_id,title,body,push_outcome,read_at FROM missed_notifications WHERE occurrence_id=?", [scheduledOccurrence.insertId]);
      assert.equal(noticeRows.length, 1, "one committed occurrence has one history record");
      assert.equal(Number(noticeRows[0].user_id), 1);
      assert.equal(noticeRows[0].title, "Medicine Missed");
      assert.match(noticeRows[0].body, /Existing.*1mg.*scheduled for/);
      assert.equal(noticeRows[0].push_outcome, "SENT");
      assert.equal(noticeRows[0].read_at, null);
      const history = await worker.fetch(new Request("https://dosebuddy.test/api/notifications/missed", {
        headers: { authorization: `Bearer ${accessToken}` }
      }), schedulerEnv);
      assert.equal(history.status, 200);
      assert.ok((await history.json() as any[]).some(row => row.eventId === `MISSED:1:1:1:${localSlot.date}:${localSlot.time}`));
      const read = await worker.fetch(new Request(`https://dosebuddy.test/api/notifications/missed/${noticeRows[0].id}/read`, {
        method: "POST", headers: { authorization: `Bearer ${accessToken}` }
      }), schedulerEnv);
      assert.equal(read.status, 200);
      const [afterRead]: any = await db.query("SELECT read_at FROM missed_notifications WHERE occurrence_id=?", [scheduledOccurrence.insertId]);
      assert.ok(afterRead[0].read_at, "read state is persisted for the next login/device");
      assert.equal(targetProviderCalls, 2, "fetching and reading history never dispatch a push");
      const secondSubscription = { ...push.subscription, endpoint: `${push.subscription.endpoint}-second-device` };
      const [secondDevice]: any = await db.query("INSERT INTO push_subscriptions (user_id,endpoint,subscription_data,active) VALUES (1,?,?,1)",
        [secondSubscription.endpoint, JSON.stringify(secondSubscription)]);
      const sendAfterNewDevice = () => worker.sendDoseNotification(schedulerEnv, db, {
        occurrence_id: scheduledOccurrence.insertId,medication_id:1,user_id:1,schedule_version:1,
        local_date:localSlot.date,time_str:localSlot.time,event_type:"MISSED",scheduled_at_utc:scheduledAt.toISOString().slice(0,23).replace("T"," "),
        medication_name:"Existing",dosage:"1mg"
      });
      await sendAfterNewDevice();
      assert.equal(targetProviderCalls, 3, "a device added within the delivery window receives its own alert");
      const [deviceAttempts]: any = await db.query(
        "SELECT subscription_id,outcome,provider_status FROM push_delivery_attempts WHERE occurrence_id=? AND event_type='MISSED' ORDER BY subscription_id",
        [scheduledOccurrence.insertId]);
      assert.deepEqual(deviceAttempts, [
        { subscription_id: 1, outcome: "SENT", provider_status: 201 },
        { subscription_id: secondDevice.insertId, outcome: "SENT", provider_status: 201 }
      ], "each device has one independent delivery record");
      await sendAfterNewDevice();
      assert.equal(targetProviderCalls, 3, "repeated processing cannot replay either device's SENT alert");
    } finally {
      globalThis.fetch = originalFetch;
      mutableWorker.sendDoseNotification = originalSendDoseNotification;
    }

    // Two independent connections race for the same user-level delivery gate.
    // Only the winner can select a subscription, even with two active devices.
    const raceEvent = "MISSED:1:1:1:2026-12-31:23:59";
    await db.query(
      "INSERT INTO missed_notifications (event_id,user_id,title,body,local_date,local_time,push_outcome) VALUES (?,1,'Medicine Missed','Fixture','2026-12-31','23:59:00','PENDING')",
      [raceEvent]
    );
    const firstGate = await createConnection({ ...mysqlConfig!, timezone: "Z" });
    const secondGate = await createConnection({ ...mysqlConfig!, timezone: "Z" });
    try {
      const claims = await Promise.all([claimMissedPush(firstGate as any, raceEvent), claimMissedPush(secondGate as any, raceEvent)]);
      assert.equal(claims.filter(Boolean).length, 1, "the database lock allows one claim across devices");
      const winner = claims[0] ? firstGate : secondGate;
      await finishMissedPush(winner as any, claims[0] || claims[1]!, "SENT");
      assert.equal(await claimMissedPush(secondGate as any, raceEvent), null, "refresh cannot replay a sent event");
    } finally {
      await firstGate.end();
      await secondGate.end();
    }

    await db.query("INSERT INTO users (id,name,email,password_hash,role) VALUES (2,'other','other@example.test',?,'PATIENT')",
      [await bcrypt.hash("other-fixture-password", 10)]);
    const otherLogin = await worker.fetch(new Request("https://dosebuddy.test/api/auth/login", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "other@example.test", password: "other-fixture-password" })
    }), workerEnv as any);
    assert.equal(otherLogin.status, 200);
    const { accessToken: otherToken } = await otherLogin.json() as any;
    const otherHistory = await worker.fetch(new Request("https://dosebuddy.test/api/notifications/missed", {
      headers: { authorization: `Bearer ${otherToken}` }
    }), workerEnv as any);
    assert.equal(otherHistory.status, 200);
    assert.deepEqual(await otherHistory.json(), [], "another user cannot list the patient's notification history");
    const [ownedNotices]: any = await db.query("SELECT id FROM missed_notifications WHERE occurrence_id=?", [scheduledOccurrence.insertId]);
    const otherRead = await worker.fetch(new Request(`https://dosebuddy.test/api/notifications/missed/${ownedNotices[0].id}/read`, {
      method: "POST", headers: { authorization: `Bearer ${otherToken}` }
    }), workerEnv as any);
    assert.equal(otherRead.status, 404, "another user cannot mark the patient's notification as read");

    // Exercise the actual SQL boundary using the disposable database, not a mock.
    const event = {occurrenceId:Number(scheduledOccurrence.insertId), medicationId:1, userId:1, scheduleVersion:1,
      localDate:localSlot.date, localTime:localSlot.time, eventType:"MISSED" as const};
    assert.equal(await occurrenceIsCurrent(db as any, event), true);
    const [activation]: any = await db.query("INSERT INTO activities (user_id,type,message,related_entity_type,related_entity_id,created_at) VALUES (1,'MEDICINE_RESCHEDULED','test boundary','MEDICATION',1,?)", [new Date(scheduledAt.getTime()+1000)]);
    assert.equal(await occurrenceIsCurrent(db as any, event), false, "a slot before schedule activation cannot dispatch");
    await db.query("DELETE FROM activities WHERE id=?", [activation.insertId]);
    assert.equal(await occurrenceIsCurrent(db as any, event), true);

    // The dashboard read stays read-only. When Snooze opens 30 minutes before
    // due, the dedicated POST prepares the occurrence before applying Snooze.
    // Exercise the real GET and both POSTs, including the database-clock wake
    // time and the original one-hour cap.
    const nowForSnooze = Date.now();
    const earlyZone = ["Asia/Kolkata", "UTC", "Pacific/Honolulu"].find(zone =>
      zonedParts(nowForSnooze, zone).date === zonedParts(nowForSnooze + 25 * 60_000, zone).date)!;
    const earlySlot = zonedParts(nowForSnooze + 25 * 60_000, earlyZone);
    await db.query("UPDATE users SET time_zone=? WHERE id=1", [earlyZone]);
    await db.query("INSERT INTO medications (id,user_id,name,dosage,instructions,start_date,end_date,active,schedule_version) VALUES (901,1,'Early snooze fixture','1 tablet',NULL,?,?,1,1)", [earlySlot.date, earlySlot.date]);
    await db.query("INSERT INTO medication_times (medication_id,time_of_day) VALUES (901,?)", [`${earlySlot.time}:00`]);
    const earlyRead = await worker.fetch(new Request(`https://dosebuddy.test/api/logs/today/1?date=${earlySlot.date}`, {
      headers: { authorization: `Bearer ${accessToken}` }
    }), workerEnv as any);
    assert.equal(earlyRead.status, 200);
    const earlyDose = (await earlyRead.json() as any[]).find(dose => Number(dose.medicationId) === 901);
    assert.ok(earlyDose, "the early dose appears in the dashboard schedule");
    assert.equal(earlyDose.occurrence_id, null, "reading the dashboard does not create a dose occurrence");
    const prepared = await worker.fetch(new Request("https://dosebuddy.test/api/doses/prepare-snooze", {
      method: "POST", headers: { authorization: `Bearer ${accessToken}`, "content-type": "application/json" },
      body: JSON.stringify({ medicationId: 901, date: earlySlot.date, time: earlySlot.time })
    }), workerEnv as any);
    const preparedBody = await prepared.json() as { occurrenceId?: number; message?: string };
    assert.equal(prepared.status, 200, preparedBody.message);
    const { occurrenceId } = preparedBody;
    assert.ok(Number(occurrenceId) > 0, "the prepare action exposes a Snooze occurrence ID");
    const earlySnooze = await worker.fetch(new Request(`https://dosebuddy.test/api/doses/${occurrenceId}/snooze`, {
      method: "POST", headers: { authorization: `Bearer ${accessToken}`, "content-type": "application/json" },
      body: JSON.stringify({ minutes: 10 })
    }), workerEnv as any);
    assert.equal(earlySnooze.status, 200, await earlySnooze.text());
    const [earlyRows]: any = await db.query("SELECT scheduled_at_utc,snooze_until,state FROM dose_occurrences WHERE id=?", [occurrenceId]);
    assert.equal(earlyRows[0].state, "PENDING");
    const wakeOffset = earlyRows[0].snooze_until.getTime() - earlyRows[0].scheduled_at_utc.getTime();
    assert.ok(wakeOffset >= 10 * 60_000 - 1000 && wakeOffset <= 10 * 60_000 + 1000,
      "an early 10-minute Snooze wakes ten minutes after the scheduled dose");
    await db.query("UPDATE users SET time_zone=? WHERE id=1", [expectedTimeZone]);

    const [events]: any = await db.query("SELECT event_id FROM push_delivery_attempts WHERE event_id LIKE 'duplicate%' ORDER BY id");
    assert.equal(new Set(events.map((row: any) => row.event_id)).size, 2);
  } finally {
    await db.query("SET FOREIGN_KEY_CHECKS=0; DROP TABLE IF EXISTS ai_messages,ai_conversations,missed_notifications,push_delivery_attempts,streak_legacy_evidence,streak_dose_history,dose_occurrences,push_subscriptions,intake_logs,activities,medication_times,symptom_entries,vital_records,bmi_records,medications,users; SET FOREIGN_KEY_CHECKS=1");
    await db.end();
  }
});
