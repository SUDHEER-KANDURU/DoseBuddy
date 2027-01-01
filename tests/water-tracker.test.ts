import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import worker from "../cloudflare-worker/index.ts";
import { waterAmount, waterGoal, waterLocalDate, waterNextReminderAt, waterReminderExpiresAt, waterReminderSlot } from "../cloudflare-worker/water-tracker.ts";

test("water inputs and local days are bounded, with no height-based prescription", () => {
  for (const value of [0, -1, 1.5, 2001, "250", null]) assert.equal(waterAmount(value), null);
  assert.equal(waterAmount(250), 250);
  for (const value of [249, 6001, "2000", null]) assert.equal(waterGoal(value), null);
  assert.equal(waterGoal(2000), 2000);
  assert.equal(waterLocalDate(new Date("2026-12-31T23:30:00Z"), "Asia/Kolkata"), "2027-01-01");
  assert.equal(waterLocalDate(new Date("2026-12-31T23:30:00Z"), "America/Los_Angeles"), "2026-12-31");
  assert.equal(waterLocalDate(new Date(), "Invalid/Zone"), null);
});

test("water reminders require opt-in and honor local wake, quiet, pause, and clinician limit", () => {
  const prefs = { remindersEnabled: true, clinicianLimit: false, pausedLocalDate: null,
    intervalMinutes: 120, wakeStart: "07:00", wakeEnd: "21:00", quietStart: "12:00", quietEnd: "13:00" };
  assert.deepEqual(waterReminderSlot(new Date("2026-06-01T09:00:00Z"), "UTC", prefs), { localDate: "2026-06-01", slot: "09:00" });
  assert.equal(waterReminderSlot(new Date("2026-06-01T12:00:00Z"), "UTC", { ...prefs, intervalMinutes: 60 }), null);
  assert.equal(waterReminderSlot(new Date("2026-06-01T09:00:00Z"), "UTC", { ...prefs, remindersEnabled: false }), null);
  assert.equal(waterReminderSlot(new Date("2026-06-01T09:00:00Z"), "UTC", { ...prefs, clinicianLimit: true }), null);
  assert.equal(waterReminderSlot(new Date("2026-06-01T09:00:00Z"), "UTC", { ...prefs, pausedLocalDate: "2026-06-01" }), null);
  assert.equal(waterReminderSlot(new Date("2026-06-01T23:00:00Z"), "UTC", prefs), null);
});

test("a delayed water Cron run never starts a catch-up reminder", () => {
  const prefs = { remindersEnabled: true, clinicianLimit: false, pausedLocalDate: null,
    intervalMinutes: 120, wakeStart: "07:00", wakeEnd: "22:00", quietStart: "22:00", quietEnd: "07:00" };
  assert.equal(waterReminderSlot(new Date("2026-06-01T09:07:00Z"), "UTC", prefs), null);
  assert.equal(waterReminderSlot(new Date("2026-06-01T09:25:00Z"), "UTC", prefs), null);
  assert.deepEqual(waterReminderSlot(new Date("2026-06-01T09:25:00Z"), "UTC", prefs, 30 * 60_000), { localDate: "2026-06-01", slot: "09:00" }, "an existing failed attempt can retry before expiry");
  assert.equal(waterReminderSlot(new Date("2026-06-01T09:31:00Z"), "UTC", prefs), null);
  assert.deepEqual(waterReminderSlot(new Date("2026-06-01T15:04:00Z"), "UTC", prefs), { localDate: "2026-06-01", slot: "15:00" });
});

test("water reminder slot expires at 30 minutes using the user's local timezone", () => {
  const prefs = { remindersEnabled: true, clinicianLimit: false, pausedLocalDate: null,
    intervalMinutes: 120, wakeStart: "07:00", wakeEnd: "22:00", quietStart: "22:00", quietEnd: "07:00" };
  assert.equal(waterReminderExpiresAt("2026-06-01", "09:00", "UTC"), Date.parse("2026-06-01T09:30:00Z"));
  assert.deepEqual(waterReminderSlot(new Date("2026-06-01T09:29:59Z"), "UTC", prefs, 30 * 60_000), { localDate: "2026-06-01", slot: "09:00" });
  assert.equal(waterReminderSlot(new Date("2026-06-01T09:30:00Z"), "UTC", prefs), null);
  assert.equal(waterReminderExpiresAt("2026-03-08", "02:30", "America/New_York"), Date.parse("2026-03-08T07:30:00Z"));
});

test("overnight windows, daylight saving gaps, pause, snooze, and goal completion", () => {
  const overnight = { remindersEnabled: true, clinicianLimit: false, pausedLocalDate: null,
    intervalMinutes: 120, wakeStart: "22:00", wakeEnd: "06:00", quietStart: "00:00", quietEnd: "00:00" };
  assert.deepEqual(waterReminderSlot(new Date("2026-06-02T00:00:00Z"), "UTC", overnight), { localDate: "2026-06-02", slot: "00:00" });
  assert.equal(waterReminderSlot(new Date("2026-06-02T06:00:00Z"), "UTC", overnight), null);
  assert.equal(waterReminderSlot(new Date("2026-06-02T00:00:00Z"), "UTC", { ...overnight, pausedLocalDate: "2026-06-02" }), null);
  assert.equal(waterReminderSlot(new Date("2026-06-02T00:00:00Z"), "UTC", { ...overnight, snoozedUntil: "2026-06-02T01:00:00Z" }), null);
  assert.equal(waterNextReminderAt(new Date("2026-06-01T23:00:00Z"), "UTC", overnight, 2000, 2000),
    "2026-06-02T00:00:00.000Z", "a reached goal stops today's reminders but tomorrow resumes");
  const dst = { ...overnight, wakeStart: "00:00", wakeEnd: "06:00" };
  assert.deepEqual(waterReminderSlot(new Date("2026-03-08T07:00:00Z"), "America/New_York", dst),
    { localDate: "2026-03-08", slot: "02:00" }, "a spring-forward gap resolves to its first valid instant");
  assert.equal(waterNextReminderAt(new Date("2026-03-08T06:00:00Z"), "America/New_York", dst, 0, 1800),
    "2026-03-08T07:00:00.000Z");
  assert.deepEqual(waterReminderSlot(new Date("2026-06-01T09:00:00Z"), "UTC", {
    ...overnight, wakeStart: "07:00", wakeEnd: "21:00" }), { localDate: "2026-06-01", slot: "09:00" });
  assert.equal(waterReminderSlot(new Date("2026-06-01T09:00:00Z"), "Asia/Kolkata", {
    ...overnight, wakeStart: "07:00", wakeEnd: "21:00" }), null,
    "a time-zone change re-evaluates the schedule in the stored user zone");
});

class WaterDb {
  actor: any = { id: 1, email: "water@example.test", password_hash: "password123", role: "PATIENT", time_zone: "Asia/Kolkata", auth_version: 0 };
  rows: any[] = [];
  prefs: any = null;
  nextId = 1;
  async query(sql: string, values: any[] = []): Promise<any> {
    if (sql.includes("FROM users WHERE email=?") || sql.includes("FROM users WHERE id=?")) return [[this.actor], undefined];
    if (sql.startsWith("UPDATE users SET password_hash")) return [{ affectedRows: 1 }, undefined];
    if (sql.includes("FROM water_intake_preferences WHERE user_id=?")) return [this.prefs ? [this.prefs] : [], undefined];
    if (sql.includes("COALESCE(SUM(amount_ml),0) AS totalMl")) return [[{ totalMl: this.rows.filter(row => row.user_id === values[0] && row.localDate === values[1]).reduce((sum, row) => sum + row.amountMl, 0) }], undefined];
    if (sql.includes("SELECT id,amount_ml AS amountMl,request_id AS requestId")) return [this.rows.filter(row => row.user_id === values[0] && row.localDate === values[1]).slice().reverse().map(row => ({ id: row.id, amountMl: row.amountMl, requestId: row.requestId, localDate: row.localDate })), undefined];
    if (sql.includes("INSERT IGNORE INTO water_intake_entries")) {
      const existing = this.rows.find(row => row.user_id === values[0] && row.requestId === values[5]);
      if (existing) return [{ insertId: existing.id, affectedRows: 0 }, undefined];
      const row = { id: this.nextId++, user_id: values[0], amountMl: values[1], localDate: values[3], requestId: values[5] };
      this.rows.push(row); return [{ insertId: row.id, affectedRows: 1 }, undefined];
    }
    if (sql.includes("SELECT id,amount_ml FROM water_intake_entries WHERE request_id=?")) return [this.rows.filter(row => row.requestId === values[0] && row.user_id === values[1]).map(row => ({ id: row.id, amount_ml: row.amountMl })), undefined];
    if (sql.includes("SELECT id FROM water_intake_entries WHERE user_id=?")) return [this.rows.filter(row => row.user_id === values[0]).slice().reverse().slice(0, 1), undefined];
    if (sql.includes("DELETE FROM water_intake_entries WHERE id=?")) { this.rows = this.rows.filter(row => row.id !== values[0] || row.user_id !== values[1]); return [{ affectedRows: 1 }, undefined]; }
    if (sql.includes("INSERT INTO water_intake_preferences")) {
      this.prefs = { daily_goal_ml: values[1], clinician_limit: values[2], reminders_enabled: values[3], interval_minutes: values[4],
        wake_start: values[5], wake_end: values[6], quiet_start: values[7], quiet_end: values[8], paused_local_date: values[9] };
      return [{ affectedRows: 1 }, undefined];
    }
    if (sql.startsWith("UPDATE water_intake_preferences SET snoozed_until=")) {
      if (!this.prefs || this.prefs.clinician_limit || !this.prefs.reminders_enabled) return [{ affectedRows: 0 }, undefined];
      this.prefs.snoozed_until = sql.includes("DATE_ADD") ? new Date(Date.now() + 3600000) : null;
      return [{ affectedRows: 1 }, undefined];
    }
    if (sql.includes("SUM(amount_ml) AS totalMl")) return [[], undefined];
    throw new Error(`Unexpected test query: ${sql.slice(0, 50)}`);
  }
  async beginTransaction() {}
  async commit() {}
  async rollback() {}
  async end() {}
}

async function session(db: WaterDb) {
  const result = await worker.fetch(new Request("https://dosebuddy.test/api/auth/login", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: db.actor.email, password: "password123" })
  }), { JWT_SECRET: "water-test-secret", TEST_DB_FACTORY: async () => db } as any);
  assert.equal(result.status, 200);
  return (await result.json() as any).accessToken as string;
}
async function call(db: WaterDb, token: string | null, path: string, method = "GET", body?: any) {
  return worker.fetch(new Request(`https://dosebuddy.test/api${path}`, { method,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body === undefined ? {} : { "content-type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body) }),
  { JWT_SECRET: "water-test-secret", TEST_DB_FACTORY: async () => db } as any);
}

test("authenticated water API saves, deduplicates, aggregates, updates goal, and undoes latest entry", async () => {
  const db = new WaterDb();
  assert.equal((await call(db, null, "/water/today")).status, 401);
  const token = await session(db);
  const initial = await call(db, token, "/water/today");
  assert.equal(initial.status, 200);
  assert.equal((await initial.json() as any).totalMl, 0);
  const id = "11111111-1111-4111-8111-111111111111";
  assert.equal((await call(db, token, "/water/entries", "POST", { amountMl: 0, requestId: id })).status, 400);
  const added = await call(db, token, "/water/entries", "POST", { amountMl: 250, requestId: id });
  assert.equal(added.status, 201);
  const saved = await added.json() as any;
  assert.equal(saved.state.totalMl, 250);
  assert.equal((await call(db, token, "/water/entries", "POST", { amountMl: 250, requestId: id })).status, 200);
  assert.equal(db.rows.length, 1);
  assert.equal((await call(db, token, "/water/entries", "POST", { amountMl: 500, requestId: id })).status, 409);
  const prefs = { dailyGoalMl: 1700, clinicianLimit: true, remindersEnabled: false, intervalMinutes: 180,
    wakeStart: "07:00", wakeEnd: "21:00", quietStart: "21:00", quietEnd: "07:00", pauseToday: true };
  assert.equal((await call(db, token, "/water/preferences", "PUT", { ...prefs, remindersEnabled: true })).status, 400);
  const changed = await call(db, token, "/water/preferences", "PUT", prefs);
  assert.equal(changed.status, 200);
  assert.equal((await changed.json() as any).state.preferences.dailyGoalMl, 1700);
  assert.equal((await call(db, token, `/water/entries/${saved.entryId}`, "DELETE")).status, 200);
  assert.equal(db.rows.length, 0);
  assert.equal((await call(db, token, `/water/entries/${saved.entryId}`, "DELETE")).status, 404);
  assert.equal((await call(db, token, "/water/reminders/snooze", "POST", { minutes: 60 })).status, 409,
    "clinician limit cannot be snoozed into reminders");
  const simple = await call(db, token, "/water/preferences", "PUT", {
    dailyGoalMl: 1800, clinicianLimit: false, remindersEnabled: true,
    wakeStart: "22:00", wakeEnd: "06:00", pauseToday: false
  });
  assert.equal(simple.status, 200);
  assert.equal(db.prefs.interval_minutes, 180, "server chooses the default cadence");
  assert.equal(db.prefs.quiet_start, "00:00", "advanced quiet hours are optional");
  const snoozed = await call(db, token, "/water/reminders/snooze", "POST", { minutes: 60 });
  assert.equal(snoozed.status, 200);
  assert.ok((await snoozed.json() as any).state.preferences.snoozedUntil);
  assert.equal((await call(db, token, "/water/reminders/snooze", "POST", { minutes: 0 })).status, 200);
  db.actor.role = "CAREGIVER";
  assert.equal((await call(db, token, "/water/today")).status, 403);
});

test("dashboard places the interactive glass before streaks and respects reduced motion", () => {
  const html = readFileSync(new URL("../DoseBuddy_frontend/index.html", import.meta.url), "utf8");
  const css = readFileSync(new URL("../DoseBuddy_frontend/water-tracker.css", import.meta.url), "utf8");
  assert.ok(html.indexOf('id="quick-symptom-recent"') < html.indexOf('id="water-card"'));
  assert.ok(html.indexOf('id="water-card"') < html.indexOf('id="streak-panel"'));
  assert.match(html, /data-water-add="250"/);
  assert.match(html, /id="water-custom-form"/);
  assert.match(html, /id="water-title"[^>]*data-i18n="dashboard.hydrationTracker"[^>]*>Hydration Tracker/);
  assert.doesNotMatch(html, /id="water-undo"|id="water-refresh"|id="water-history"/);
  assert.match(html, /id="water-settings-open"[^>]*aria-haspopup="dialog"[^>]*aria-controls="water-settings-modal"/);
  assert.match(html, /<span>Settings<\/span><\/button>/);
  assert.ok(html.indexOf('id="water-card"') < html.indexOf('id="water-settings-modal"'));
  assert.match(html, /id="water-settings-modal"[^>]*role="dialog"[^>]*aria-modal="true"/);
  assert.match(html, /id="water-next-reminder"/);
  assert.match(html, /id="water-advanced-settings"[^>]*><summary>Advanced reminder timing<\/summary>/);
  assert.match(html, /id="water-snooze"/);
  assert.doesNotMatch(html.slice(html.indexOf('id="water-card"'), html.indexOf('id="streak-panel"')), /id="water-settings-form"/);
  assert.match(css, /prefers-reduced-motion: reduce/);
});
