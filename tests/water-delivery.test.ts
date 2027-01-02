import test from "node:test";
import assert from "node:assert/strict";
import worker from "../cloudflare-worker/index.ts";

test("reached goal prevents a queued water push after intake sync", async () => {
  let pushes = 0;
  let claims = 0;
  const db = { end: async () => {}, query: async (sql: string): Promise<[any, undefined]> => {
    if (sql.includes("FROM water_intake_preferences p JOIN users u")) return [[{
      user_id: 7, daily_goal_ml: 1800, clinician_limit: 0, reminders_enabled: 1,
      interval_minutes: 120, wake_start: "07:00", wake_end: "21:00",
      quiet_start: "00:00", quiet_end: "00:00", paused_local_date: null, time_zone: "UTC"
    }], undefined];
    if (sql.includes("FROM water_intake_entries")) return [[{ user_id: 7, local_date: "2026-06-01", totalMl: 1800 }], undefined];
    if (sql.includes("FROM push_subscriptions")) return [[{ id: 9, user_id: 7, subscription_data: "{}" }], undefined];
    if (sql.includes("water_reminder_dispatches")) { claims++; return [{ affectedRows: 1 }, undefined]; }
    throw new Error(`Unexpected water goal query: ${sql.slice(0, 65)}`);
  } };
  const realNow = Date.now;
  try {
    Date.now = () => Date.parse("2026-06-01T09:00:00Z");
    await worker.processWaterReminders({ VAPID_PUBLIC_KEY: "test", VAPID_PRIVATE_KEY: "test", VAPID_EMAIL: "test@example.invalid",
      TEST_DB_FACTORY: async () => db, TEST_PUSH_SENDER: async () => { pushes++; return { ok: true, status: 201 }; }
    } as any, new Date("2026-06-01T09:00:00Z"),
    { kind: "water", userId: 7, subscriptionId: 9, localDate: "2026-06-01", slot: "09:00" });
  } finally { Date.now = realNow; }
  assert.equal(pushes, 0);
  assert.equal(claims, 0);
});

test("a queued water push is stopped when settings change before dispatch", async () => {
  let pushes = 0;
  const db = { end: async () => {}, query: async (sql: string): Promise<[any, undefined]> => {
    if (sql.includes("FROM water_intake_preferences p JOIN users u")) return [[{
      user_id: 7, daily_goal_ml: 1800, clinician_limit: 0, reminders_enabled: 1,
      interval_minutes: 120, wake_start: "07:00", wake_end: "21:00",
      quiet_start: "00:00", quiet_end: "00:00", paused_local_date: null, time_zone: "UTC"
    }], undefined];
    if (sql.includes("FROM water_intake_entries")) return [[], undefined];
    if (sql.includes("FROM push_subscriptions")) return [[{ id: 9, user_id: 7, subscription_data: "{}" }], undefined];
    if (sql.includes("UPDATE water_reminder_dispatches d")) {
      assert.match(sql, /p\.reminders_enabled=1/);
      assert.match(sql, /snoozed_until IS NULL/);
      return [{ affectedRows: 0 }, undefined];
    }
    throw new Error(`Unexpected queued water query: ${sql.slice(0, 65)}`);
  } };
  const realNow = Date.now;
  try {
    Date.now = () => Date.parse("2026-06-01T09:00:00Z");
    await worker.processWaterReminders({ VAPID_PUBLIC_KEY: "test", VAPID_PRIVATE_KEY: "test", VAPID_EMAIL: "test@example.invalid",
      TEST_DB_FACTORY: async () => db, TEST_PUSH_SENDER: async () => { pushes++; return { ok: true, status: 201 }; }
    } as any, new Date("2026-06-01T09:00:00Z"),
    { kind: "water", userId: 7, subscriptionId: 9, localDate: "2026-06-01", slot: "09:00" });
  } finally { Date.now = realNow; }
  assert.equal(pushes, 0);
});

test("water dispatch retries a definite provider failure once and never duplicates the slot", async () => {
  let state = "";
  let dueRetry = false;
  let attempts = 0;
  let pushes = 0;
  const db = {
    end: async () => {},
    query: async (sql: string, values: unknown[] = []): Promise<[any, undefined]> => {
      if (sql.includes("SET outcome='FAILED',") && sql.includes("lease_expires_at<=")) return [{ affectedRows: 0 }, undefined];
      if (sql.includes("FROM water_intake_preferences p JOIN users u")) {
        assert.match(sql, /u\.language_code/);
        return [[{
        user_id: 7, daily_goal_ml: 1800, clinician_limit: 0, reminders_enabled: 1,
        interval_minutes: 120, wake_start: "07:00", wake_end: "22:00",
        quiet_start: "22:00", quiet_end: "07:00", paused_local_date: null, time_zone: "UTC", language_code: "te"
      }], undefined];
      }
      if (sql.includes("FROM water_intake_entries")) return [[{ user_id: 7, local_date: "2026-06-01", totalMl: 0 }], undefined];
      if (sql.includes("FROM push_subscriptions")) return [[{ id: 9, user_id: 7, subscription_data: JSON.stringify({ endpoint: "https://push.example.test", keys: {} }) }], undefined];
      if (sql.includes("INSERT IGNORE INTO water_reminder_dispatches")) {
        if (state) return [{ affectedRows: 0 }, undefined];
        state = "CLAIMED"; attempts = 1;
        return [{ affectedRows: 1 }, undefined];
      }
      if (sql.includes("SET outcome='CLAIMED',attempt_count")) {
        if (state !== "FAILED" || !dueRetry || attempts >= 3) return [{ affectedRows: 0 }, undefined];
        state = "CLAIMED"; attempts++; dueRetry = false;
        return [{ affectedRows: 1 }, undefined];
      }
      if (sql.includes("UPDATE water_reminder_dispatches d")) return [{ affectedRows: state === "CLAIMED" ? 1 : 0 }, undefined];
      if (sql.includes("SET outcome=?,provider_status=?")) {
        state = String(values[0]); dueRetry = values[2] === 1;
        return [{ affectedRows: 1 }, undefined];
      }
      throw new Error(`Unexpected water dispatch query: ${sql.slice(0, 70)}`);
    }
  };
  const env: any = {
    VAPID_PUBLIC_KEY: "test", VAPID_PRIVATE_KEY: "test", VAPID_EMAIL: "test@example.invalid",
    TEST_DB_FACTORY: async () => db,
    TEST_PUSH_SENDER: async (_subscription: unknown, payload: any, _config: unknown, _fetcher: unknown, options: any) => {
      assert.equal(payload.data.type, "water-reminder");
      assert.equal(payload.data.notificationId, "water-7-9-2026-06-01-09:00");
      assert.equal(payload.tag, "dosebuddy-water-2026-06-01-09:00");
      assert.equal(payload.title, "నీరు తాగడానికి గుర్తు");
      assert.equal(options.ttl, pushes === 0 ? 1800 : 1500);
      assert.equal(options.urgency, "high");
      pushes++;
      return pushes === 1
        ? { ok: false, status: 503, expired: false, retryable: true }
        : { ok: true, status: 201, expired: false, retryable: false };
    }
  };
  const originalNow = Date.now;
  try {
    Date.now = () => Date.parse("2026-06-01T09:00:00Z");
    await worker.processWaterReminders(env, new Date("2026-06-01T09:00:00Z"));
    assert.equal(state, "FAILED");
    assert.equal(dueRetry, true);
    Date.now = () => Date.parse("2026-06-01T09:05:00Z");
    await worker.processWaterReminders(env, new Date("2026-06-01T09:05:00Z"));
    assert.equal(state, "SENT");
    await worker.processWaterReminders(env, new Date("2026-06-01T09:06:00Z"));
    assert.equal(pushes, 2);
    assert.equal(attempts, 2);
  } finally { Date.now = originalNow; }
});

test("an ambiguous water provider timeout is retried with the same device-deduplication ID", async () => {
  let state = "";
  let dueRetry = false;
  let attempts = 0;
  let pushes = 0;
  let notificationId = "";
  const db = {
    end: async () => {},
    query: async (sql: string, values: unknown[] = []): Promise<[any, undefined]> => {
      if (sql.includes("SET outcome='FAILED',") && sql.includes("lease_expires_at<=UTC_TIMESTAMP(3)"))
        return [{ affectedRows: 0 }, undefined];
      if (sql.includes("FROM water_intake_preferences p JOIN users u")) return [[{
        user_id: 7, daily_goal_ml: 1800, clinician_limit: 0, reminders_enabled: 1,
        interval_minutes: 120, wake_start: "07:00", wake_end: "22:00",
        quiet_start: "22:00", quiet_end: "07:00", paused_local_date: null, time_zone: "UTC"
      }], undefined];
      if (sql.includes("FROM water_intake_entries")) return [[{ user_id: 7, local_date: "2026-06-01", totalMl: 0 }], undefined];
      if (sql.includes("FROM push_subscriptions")) return [[{ id: 9, user_id: 7, subscription_data: "{}" }], undefined];
      if (sql.includes("INSERT IGNORE INTO water_reminder_dispatches")) {
        if (state) return [{ affectedRows: 0 }, undefined];
        state = "CLAIMED"; attempts = 1; return [{ affectedRows: 1 }, undefined];
      }
      if (sql.includes("SET outcome='CLAIMED',attempt_count")) {
        if (state !== "FAILED" || !dueRetry || attempts >= 3) return [{ affectedRows: 0 }, undefined];
        state = "CLAIMED"; attempts++; dueRetry = false; return [{ affectedRows: 1 }, undefined];
      }
      if (sql.includes("UPDATE water_reminder_dispatches d")) return [{ affectedRows: state === "CLAIMED" ? 1 : 0 }, undefined];
      if (sql.includes("SET outcome='FAILED',") && sql.includes("WHERE user_id=?")) {
        state = "FAILED"; dueRetry = true; return [{ affectedRows: 1 }, undefined];
      }
      if (sql.includes("SET outcome=?,provider_status=?")) { state = String(values[0]); return [{ affectedRows: 1 }, undefined]; }
      throw new Error(`Unexpected water timeout query: ${sql.slice(0, 70)}`);
    }
  };
  const env: any = {
    VAPID_PUBLIC_KEY: "test", VAPID_PRIVATE_KEY: "test", VAPID_EMAIL: "test@example.invalid",
    TEST_DB_FACTORY: async () => db,
    TEST_PUSH_SENDER: async (_subscription: unknown, payload: any) => {
      notificationId = payload.data.notificationId;
      pushes++;
      if (pushes === 1) throw new Error("provider request timed out");
      return { ok: true, status: 201, expired: false, retryable: false };
    }
  };
  const originalNow = Date.now;
  try {
    Date.now = () => Date.parse("2026-06-01T09:00:00Z");
    await worker.processWaterReminders(env, new Date("2026-06-01T09:00:00Z"));
    assert.equal(state, "FAILED");
    assert.equal(dueRetry, true);
    Date.now = () => Date.parse("2026-06-01T09:05:00Z");
    await worker.processWaterReminders(env, new Date("2026-06-01T09:05:00Z"));
    assert.equal(state, "SENT");
    assert.equal(pushes, 2);
    assert.equal(notificationId, "water-7-9-2026-06-01-09:00");
  } finally { Date.now = originalNow; }
});

test("an already-queued water delivery uses only the remaining slot TTL", async () => {
  let finalUpdate: { sql: string; values: unknown[] } | null = null;
  let sentPayload: any;
  let sentOptions: any;
  const db = {
    end: async () => {},
    query: async (sql: string, values: unknown[] = []): Promise<[any, undefined]> => {
      if (sql.includes("SET outcome='FAILED',") && sql.includes("lease_expires_at<=")) return [{ affectedRows: 0 }, undefined];
      if (sql.includes("FROM water_intake_preferences p JOIN users u")) return [[{
        user_id: 7, daily_goal_ml: 1800, clinician_limit: 0, reminders_enabled: 1,
        interval_minutes: 120, wake_start: "07:00", wake_end: "22:00",
        quiet_start: "22:00", quiet_end: "07:00", paused_local_date: null, time_zone: "UTC"
      }], undefined];
      if (sql.includes("FROM water_intake_entries")) return [[], undefined];
      if (sql.includes("FROM push_subscriptions")) return [[{ id: 9, user_id: 7, subscription_data: "{}" }], undefined];
      if (sql.includes("INSERT IGNORE INTO water_reminder_dispatches")) return [{ affectedRows: 1 }, undefined];
      if (sql.includes("UPDATE water_reminder_dispatches d")) {
        assert.match(sql, /snoozed_until IS NULL/);
        assert.match(sql, /SUM\(w\.amount_ml\)/);
        assert.match(sql, /s\.active=1/);
        return [{ affectedRows: 1 }, undefined];
      }
      if (sql.includes("SET outcome=?,provider_status=?")) { finalUpdate = { sql, values }; return [{ affectedRows: 1 }, undefined]; }
      throw new Error(`Unexpected delayed water query: ${sql.slice(0, 70)}`);
    }
  };
  const originalNow = Date.now;
  try {
    Date.now = () => Date.parse("2026-06-01T09:25:00Z");
    await worker.processWaterReminders({
      VAPID_PUBLIC_KEY: "test", VAPID_PRIVATE_KEY: "test", VAPID_EMAIL: "test@example.invalid",
      TEST_DB_FACTORY: async () => db,
      TEST_PUSH_SENDER: async (_subscription: unknown, payload: any, _config: unknown, _fetcher: unknown, options: any) => {
        sentPayload = payload;
        sentOptions = options;
        return { ok: false, status: 503, expired: false, retryable: true };
      }
    } as any, new Date("2026-06-01T09:25:00Z"),
    { kind: "water", userId: 7, subscriptionId: 9, localDate: "2026-06-01", slot: "09:00" });
  } finally { Date.now = originalNow; }
  assert.equal(sentOptions.ttl, 300);
  assert.equal(sentPayload.data.expiresAt, Date.parse("2026-06-01T09:30:00Z"));
  assert.ok(finalUpdate);
  assert.match(finalUpdate!.sql, /DATE_ADD\(UTC_TIMESTAMP\(3\),INTERVAL 5 MINUTE\)\s*<\?/);
  assert.equal(finalUpdate!.values[2], 1);
  assert.equal(finalUpdate!.values[3], "2026-06-01 09:30:00.000");
});

test("water reminder totals and subscriptions are read in batches", async () => {
  const calls: Array<[string, unknown[]]> = [];
  const db = {
    end: async () => {},
    query: async (sql: string, values: unknown[] = []): Promise<[any, undefined]> => {
      calls.push([sql, values]);
      if (sql.includes("SET outcome='FAILED',") && sql.includes("lease_expires_at<=")) return [{ affectedRows: 0 }, undefined];
      if (sql.includes("FROM water_intake_preferences p JOIN users u")) return [[7, 8, 9].map(user_id => ({
        user_id, daily_goal_ml: 1800, clinician_limit: 0, reminders_enabled: 1,
        interval_minutes: 120, wake_start: "07:00", wake_end: "22:00",
        quiet_start: "22:00", quiet_end: "07:00", paused_local_date: null, time_zone: "UTC"
      })), undefined];
      if (sql.includes("FROM water_intake_entries")) return [[], undefined];
      if (sql.includes("FROM push_subscriptions")) return [[], undefined];
      throw new Error(`Unexpected query: ${sql.slice(0, 70)}`);
    }
  };
  await worker.processWaterReminders({
    VAPID_PUBLIC_KEY: "test", VAPID_PRIVATE_KEY: "test", VAPID_EMAIL: "test@example.invalid",
    TEST_DB_FACTORY: async () => db
  } as any, new Date("2026-06-01T09:00:00Z"));
  assert.equal(calls.filter(([sql]) => sql.includes("FROM water_intake_entries")).length, 1);
  assert.equal(calls.filter(([sql]) => sql.includes("FROM push_subscriptions")).length, 1);
  assert.deepEqual(calls.find(([sql]) => sql.includes("FROM water_intake_entries"))?.[1],
    [7, "2026-06-01", 8, "2026-06-01", 9, "2026-06-01"]);
});

test("water reminders fan out independently to every active device", async () => {
  const claimed = new Set<number>();
  const delivered: number[] = [];
  const db = {
    end: async () => {},
    query: async (sql: string, values: unknown[] = []): Promise<[any, undefined]> => {
      if (sql.includes("SET outcome='FAILED',") && sql.includes("lease_expires_at<=")) return [{ affectedRows: 0 }, undefined];
      if (sql.includes("FROM water_intake_preferences p JOIN users u")) return [[{
        user_id: 7, daily_goal_ml: 1800, clinician_limit: 0, reminders_enabled: 1,
        interval_minutes: 120, wake_start: "07:00", wake_end: "22:00",
        quiet_start: "22:00", quiet_end: "07:00", paused_local_date: null, time_zone: "UTC"
      }], undefined];
      if (sql.includes("FROM water_intake_entries")) return [[], undefined];
      if (sql.includes("FROM push_subscriptions")) return [[
        { id: 9, user_id: 7, subscription_data: "{}" },
        { id: 10, user_id: 7, subscription_data: "{}" }
      ], undefined];
      if (sql.includes("INSERT IGNORE INTO water_reminder_dispatches")) {
        const subscriptionId = Number(values[0]);
        if (claimed.has(subscriptionId)) return [{ affectedRows: 0 }, undefined];
        claimed.add(subscriptionId);
        return [{ affectedRows: 1 }, undefined];
      }
      if (sql.includes("UPDATE water_reminder_dispatches d")) return [{ affectedRows: 1 }, undefined];
      if (sql.includes("SET outcome=?,provider_status=?")) return [{ affectedRows: 1 }, undefined];
      throw new Error(`Unexpected multi-device water query: ${sql.slice(0, 70)}`);
    }
  };
  const originalNow = Date.now;
  try {
    Date.now = () => Date.parse("2026-06-01T09:00:00Z");
    await worker.processWaterReminders({
      VAPID_PUBLIC_KEY: "test", VAPID_PRIVATE_KEY: "test", VAPID_EMAIL: "test@example.invalid",
      TEST_DB_FACTORY: async () => db,
      TEST_PUSH_SENDER: async (_subscription: any, payload: any) => {
        assert.equal(payload.data.type, "water-reminder");
        delivered.push(delivered.length + 1);
        return { ok: true, status: 201, expired: false, retryable: false };
      }
    } as any, new Date("2026-06-01T09:00:00Z"));
  } finally { Date.now = originalNow; }
  assert.equal(delivered.length, 2);
  assert.equal(claimed.size, 2);
});
