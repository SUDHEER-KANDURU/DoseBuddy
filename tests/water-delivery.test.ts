import test from "node:test";
import assert from "node:assert/strict";
import worker from "../cloudflare-worker/index.ts";

test("water dispatch retries a definite provider failure once and never duplicates the slot", async () => {
  let state = "";
  let dueRetry = false;
  let attempts = 0;
  let pushes = 0;
  const db = {
    end: async () => {},
    query: async (sql: string, values: unknown[] = []): Promise<[any, undefined]> => {
      if (sql.includes("SET outcome='FAILED',") && sql.includes("lease_expires_at<=")) return [{ affectedRows: 0 }, undefined];
      if (sql.includes("FROM water_intake_preferences p JOIN users u")) return [[{
        user_id: 7, daily_goal_ml: 1800, clinician_limit: 0, reminders_enabled: 1,
        interval_minutes: 120, wake_start: "07:00", wake_end: "22:00",
        quiet_start: "22:00", quiet_end: "07:00", paused_local_date: null, time_zone: "UTC"
      }], undefined];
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
      assert.equal(options.ttl, 1800);
      pushes++;
      return pushes === 1
        ? { ok: false, status: 503, expired: false, retryable: true }
        : { ok: true, status: 201, expired: false, retryable: false };
    }
  };
  await worker.processWaterReminders(env, new Date("2026-06-01T09:00:00Z"));
  assert.equal(state, "FAILED");
  assert.equal(dueRetry, true);
  await worker.processWaterReminders(env, new Date("2026-06-01T09:05:00Z"));
  assert.equal(state, "SENT");
  await worker.processWaterReminders(env, new Date("2026-06-01T09:06:00Z"));
  assert.equal(pushes, 2);
  assert.equal(attempts, 2);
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
  await worker.processWaterReminders(env, new Date("2026-06-01T09:00:00Z"));
  assert.equal(state, "FAILED");
  assert.equal(dueRetry, true);
  await worker.processWaterReminders(env, new Date("2026-06-01T09:05:00Z"));
  assert.equal(state, "SENT");
  assert.equal(pushes, 2);
  assert.equal(notificationId, "water-7-9-2026-06-01-09:00");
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
