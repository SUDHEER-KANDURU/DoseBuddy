import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createConnection } from "mysql2/promise";
import bcrypt from "bcryptjs";
import worker from "../../cloudflare-worker/index.ts";
import { waterLocalDate } from "../../cloudflare-worker/water-tracker.ts";
import { canonicalTimeZone } from "../../cloudflare-worker/scheduling.ts";
import { disposableMysqlConfig, disposableMysqlUrl } from "./safe-db.ts";

const url = disposableMysqlUrl();
const config = disposableMysqlConfig();

test("water migration and authenticated records on disposable MySQL", { skip: !url }, async () => {
  assert.equal(config?.host, "127.0.0.1");
  assert.match(config?.database ?? "", /^dosebuddy_test_water_[0-9]{8}_[a-f0-9]{8}$/);
  const db = await createConnection({ ...config!, timezone: "Z", multipleStatements: true });
  try {
    const [[identity]]: any = await db.query("SELECT DATABASE() AS db,@@port AS port");
    assert.equal(identity.db, config!.database);
    assert.equal(Number(identity.port), 3306);
    const [[{ n }]]: any = await db.query("SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema=DATABASE()");
    assert.equal(Number(n), 0, "refusing fixtures unless the disposable schema is empty");
    await db.query(`CREATE TABLE users (id BIGINT NOT NULL PRIMARY KEY,name VARCHAR(100),email VARCHAR(255),password_hash VARCHAR(255),role VARCHAR(20),time_zone VARCHAR(64),auth_version INT NOT NULL DEFAULT 0);
      CREATE TABLE push_subscriptions (id INT NOT NULL PRIMARY KEY,user_id BIGINT NOT NULL,subscription_data TEXT NOT NULL,active TINYINT(1) NOT NULL DEFAULT 1);`);
    const migration = readFileSync(new URL("../../scripts/migration/water-tracker.sql", import.meta.url), "utf8");
    await db.query(migration);
    await db.query(migration);
    const [[{ tables }]]: any = await db.query("SELECT COUNT(*) AS tables FROM information_schema.tables WHERE table_schema=DATABASE() AND table_name LIKE 'water_%'");
    assert.equal(Number(tables), 3);
    const hash = await bcrypt.hash("disposable-water-only", 10);
    await db.query("INSERT INTO users(id,name,email,password_hash,role,time_zone) VALUES (1,'Water patient','water@example.test',?,'PATIENT','Asia/Kolkata'),(2,'Other patient','other@example.test',?,'PATIENT','UTC')", [hash, hash]);
    const env = { JWT_SECRET: "disposable-water-test-secret", TEST_DB_FACTORY: async () => createConnection({ ...config!, timezone: "Z", multipleStatements: false }) } as any;
    const login = async (email: string) => {
      const response = await worker.fetch(new Request("https://dosebuddy.test/api/auth/login", {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email, password: "disposable-water-only" })
      }), env);
      assert.equal(response.status, 200);
      return (await response.json() as any).accessToken as string;
    };
    const token = await login("water@example.test"), otherToken = await login("other@example.test");
    const send = (path: string, token: string, method = "GET", body?: any) => worker.fetch(new Request(`https://dosebuddy.test/api${path}`, {
      method, headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body)
    }), env);
    assert.equal((await send("/water/today", token)).status, 200);
    const localDate = waterLocalDate(new Date(), "Asia/Kolkata");
    const id = "e05f820e-4d9e-4627-a9b9-49febc64476a";
    const [first, second] = await Promise.all([
      send("/water/entries", token, "POST", { amountMl: 250, requestId: id }),
      send("/water/entries", token, "POST", { amountMl: 250, requestId: id })
    ]);
    assert.deepEqual([first.status, second.status].sort(), [200, 201]);
    const [[entry]]: any = await db.query("SELECT id,amount_ml,DATE_FORMAT(local_date,'%Y-%m-%d') AS localDate,time_zone FROM water_intake_entries WHERE user_id=1");
    assert.equal(entry.amount_ml, 250);
    assert.equal(entry.localDate, localDate);
    assert.equal(entry.time_zone, canonicalTimeZone("Asia/Kolkata"));
    assert.equal((await send("/water/entries", token, "POST", { amountMl: 500, requestId: id })).status, 409);
    assert.equal((await send(`/water/entries/${entry.id}`, otherToken, "DELETE")).status, 404);
    assert.equal((await (await send("/water/today", otherToken)).json() as any).totalMl, 0);
    const settings = { dailyGoalMl: 1750, clinicianLimit: false, remindersEnabled: true, intervalMinutes: 120,
      wakeStart: "08:00", wakeEnd: "20:00", quietStart: "12:00", quietEnd: "13:00", pauseToday: true };
    assert.equal((await send("/water/preferences", token, "PUT", settings)).status, 200);
    const [[prefs]]: any = await db.query("SELECT daily_goal_ml,reminders_enabled,DATE_FORMAT(paused_local_date,'%Y-%m-%d') AS pausedLocalDate FROM water_intake_preferences WHERE user_id=1");
    assert.equal(prefs.daily_goal_ml, 1750);
    assert.equal(prefs.reminders_enabled, 1);
    assert.equal(prefs.pausedLocalDate, localDate);
    assert.equal((await send("/water/preferences", token, "PUT", { ...settings, clinicianLimit: true })).status, 400);
    assert.equal((await send("/water/history?days=7", token)).status, 200);
    assert.equal((await send(`/water/entries/${entry.id}`, token, "DELETE")).status, 200);
    assert.equal((await send(`/water/entries/${entry.id}`, token, "DELETE")).status, 404);
    const [[{ count }]]: any = await db.query("SELECT COUNT(*) AS count FROM water_intake_entries");
    assert.equal(Number(count), 0);
  } finally { await db.end(); }
});
