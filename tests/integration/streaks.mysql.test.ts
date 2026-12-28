import test from "node:test";
import assert from "node:assert/strict";
import { createConnection } from "mysql2/promise";
import bcrypt from "bcryptjs";
import { readFile } from "node:fs/promises";
import worker from "../../cloudflare-worker/index.ts";
import { archiveMedicationDoses } from "../../cloudflare-worker/streak-history.ts";
import { disposableMysqlConfig, disposableMysqlUrl } from "./safe-db.ts";

const config = disposableMysqlConfig(), url = disposableMysqlUrl();
test("streak route derives owned occurrence days and persists earned badges", { skip: !url }, async t => {
  assert.match(config?.database ?? "", /^dosebuddy_test_streak_[0-9]{8}_[a-f0-9]{8}$/);
  const db = await createConnection({ ...config!, timezone: "Z", multipleStatements: true });
  try {
    const [[identity]]: any = await db.query("SELECT DATABASE() AS db,@@port AS port");
    assert.equal(identity.db, config!.database); assert.equal(Number(identity.port), 3306);
    const [[{ n }]]: any = await db.query("SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema=DATABASE()");
    assert.equal(Number(n), 0);
    await db.query(`CREATE TABLE users(id BIGINT PRIMARY KEY,name VARCHAR(100),email VARCHAR(255),password_hash VARCHAR(255),role VARCHAR(20),time_zone VARCHAR(64));
      CREATE TABLE medications(id BIGINT PRIMARY KEY,user_id BIGINT,name VARCHAR(255),dosage VARCHAR(255),active TINYINT,schedule_version INT,start_date DATE,end_date DATE);
      CREATE TABLE medication_times(id BIGINT PRIMARY KEY,medication_id BIGINT,time_of_day TIME);
      CREATE TABLE dose_occurrences(id BIGINT PRIMARY KEY,user_id BIGINT,medication_id BIGINT,schedule_version INT,local_date DATE,local_time TIME,state VARCHAR(20),taken_at DATETIME(3),updated_at DATETIME(3) DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3));
      CREATE TABLE intake_logs(id BIGINT PRIMARY KEY,marker_user_id BIGINT,medication_id BIGINT,date DATE,time TIME,status VARCHAR(16),occurrence_id BIGINT NULL);
      CREATE TABLE user_streaks(id BIGINT AUTO_INCREMENT PRIMARY KEY,user_id BIGINT NOT NULL UNIQUE,current_streak INT NOT NULL,longest_streak INT NOT NULL,last_perfect_date DATE NULL,unlocked_badges VARCHAR(1000),updated_at DATETIME);`);
    const migration = await readFile(new URL("../../scripts/migration/streak-history.sql", import.meta.url), "utf8");
    await db.query(migration);
    await db.query(migration);
    const [[schema]]: any = await db.query("SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema=DATABASE() AND table_name='streak_dose_history'");
    assert.equal(Number(schema.n), 1);
    const hash = await bcrypt.hash("disposable-streak-test", 10);
    await db.query("INSERT INTO users VALUES (1,'Patient','patient@example.test',?,'PATIENT','UTC'),(2,'Other','other@example.test',?,'PATIENT','UTC')", [hash, hash]);
    await db.query("INSERT INTO medications VALUES (10,1,'Example','5 mg',1,1,'2026-12-01','2026-12-31')");
    await db.query("INSERT INTO medication_times VALUES (1,10,'08:00:00'),(2,10,'20:00:00')");
    await db.query("INSERT INTO medications VALUES (11,1,'New today','1 mg',1,1,'2026-12-16','2026-12-31')");
    await db.query("INSERT INTO medication_times VALUES (3,11,'10:00:00')");
    await db.query("INSERT INTO intake_logs VALUES (100,1,10,'2026-12-12','08:00:00','TAKEN',NULL)");
    await db.query(`INSERT INTO dose_occurrences VALUES
      (1,1,10,1,'2026-12-13','08:00:00','TAKEN',NULL,NOW(3)),(2,1,10,1,'2026-12-13','20:00:00','TAKEN',NULL,NOW(3)),
      (3,1,10,1,'2026-12-14','08:00:00','TAKEN',NULL,NOW(3)),(4,1,10,1,'2026-12-14','20:00:00','TAKEN',NULL,NOW(3)),
      (5,1,10,1,'2026-12-15','08:00:00','TAKEN',NULL,NOW(3)),(6,1,10,1,'2026-12-15','20:00:00','TAKEN',NULL,NOW(3)),
      (7,1,10,1,'2026-12-16','08:00:00','TAKEN',NULL,NOW(3)),(8,2,10,1,'2026-12-15','08:00:00','TAKEN',NULL,NOW(3))`);
    const env = { JWT_SECRET: "disposable-streak-secret", TEST_DB_FACTORY: async () => createConnection({ ...config!, timezone: "Z" }) } as any;
    t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-16T12:00:00Z") });
    const login = await worker.fetch(new Request("https://dosebuddy.test/api/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: "patient@example.test", password: "disposable-streak-test" }) }), env);
    assert.equal(login.status, 200);
    const { accessToken } = await login.json() as any;
    const request = (id: number) => worker.fetch(new Request(`https://dosebuddy.test/api/streaks/${id}`, { headers: { authorization: `Bearer ${accessToken}` } }), env);
    const first = await request(1); assert.equal(first.status, 200, await first.clone().text());
    const value = await first.json() as any;
    assert.equal(value.currentStreak, 3, "future 20:00 dose keeps today incomplete");
    assert.equal(value.longestStreak, 3);
    assert.equal(value.perfectDaysThisWeek, 2);
    assert.deepEqual(value.todayProgress, { total: 3, taken: 1, missed: 0, skipped: 0, pending: 2, unknown: 0 });
    assert.equal(value.allBadges.find((b: any) => b.key === "three_day").unlocked, true);
    const again = await request(1); assert.equal(again.status, 200);
    assert.equal((await again.json() as any).newlyUnlockedBadge, null);
    const [[stored]]: any = await db.query("SELECT current_streak,longest_streak,unlocked_badges FROM user_streaks WHERE user_id=1");
    assert.equal(stored.current_streak, 3); assert.match(stored.unlocked_badges, /three_day/);
    await db.query("UPDATE user_streaks SET longest_streak=99 WHERE user_id=1");
    const corrected = await request(1); assert.equal(corrected.status, 200);
    assert.equal((await corrected.json() as any).longestStreak, 3, "stored best cannot exceed verified evidence");
    const [[correctedStore]]: any = await db.query("SELECT longest_streak FROM user_streaks WHERE user_id=1");
    assert.equal(correctedStore.longest_streak, 3);
    assert.equal((await request(2)).status, 403);
    await db.query("UPDATE dose_occurrences SET state='MISSED' WHERE id=7");
    const broken = await request(1); assert.equal((await broken.json() as any).currentStreak, 0);
    await db.beginTransaction();
    await archiveMedicationDoses(db as any, 10, 1, "UTC", "2026-12-16");
    await archiveMedicationDoses(db as any, 10, 1, "UTC", "2026-12-16");
    await db.query("DELETE FROM dose_occurrences WHERE user_id=1");
    await db.query("DELETE FROM intake_logs WHERE medication_id=10");
    await db.query("DELETE FROM medication_times WHERE medication_id=10");
    await db.query("DELETE FROM medications WHERE id=10");
    await db.commit();
    const [[count]]: any = await db.query("SELECT COUNT(*) AS n FROM streak_dose_history WHERE user_id=1");
    assert.equal(Number(count.n), 7, "archive is idempotent and survives medicine deletion");
    const [[legacy]]: any = await db.query("SELECT COUNT(*) AS n FROM streak_legacy_evidence WHERE user_id=1 AND recorded_state='TAKEN'");
    assert.equal(Number(legacy.n), 1, "legacy proof survives deletion without awarding an unproven perfect day");
    const preserved = await request(1); assert.equal(preserved.status, 200);
    assert.equal((await preserved.json() as any).longestStreak, 3);
  } finally { await db.end(); }
});
