import test from "node:test";
import assert from "node:assert/strict";
import worker from "../cloudflare-worker/index.ts";
import { webPushFixture } from "./web-push-fixture.ts";

test("scheduled dose claims two devices and dispatches them in separate queue invocations", async () => {
  const fixture = await webPushFixture();
  const queued: any[] = [];
  const outcomes = new Map<number, string>();
  const started = new Set<number>();
  const subscriptions = [17, 22].map(id => ({ id, user_id: 3,
    subscription_data: JSON.stringify({ ...fixture.subscription, endpoint: `https://push.example.test/device-${id}` }) }));
  const dose = { occurrence_id: 1, medication_id: 2, user_id: 3, schedule_version: 7,
    local_date: "2026-10-11", time_str: "08:00", event_type: "REMINDER",
    medication_name: "Medicine", dosage: "5mg", scheduled_at_utc: new Date(Date.now() - 30_000).toISOString(),
    snooze_until: null };
  const db: any = {
    query: async (sql: string, values: unknown[] = []) => {
      if (sql.includes("FROM dose_occurrences o JOIN medications m") && sql.includes("WHERE o.id=?")) return [[dose], undefined];
      if (sql.includes("FROM push_subscriptions ps JOIN users u ON u.id=ps.user_id") && sql.includes("ps.user_id=?"))
        return [sql.includes("AND ps.id=?") ? subscriptions.filter(sub => sub.id === Number(values[1])) : subscriptions, undefined];
      if (sql.startsWith("INSERT IGNORE INTO push_delivery_attempts")) {
        const id = Number(values[5]);
        if (outcomes.has(id)) return [{ affectedRows: 0 }, undefined];
        outcomes.set(id, "CLAIMED");
        return [{ affectedRows: 1 }, undefined];
      }
      if (sql.startsWith("UPDATE push_delivery_attempts") && sql.includes("SET outcome='CLAIMED'")) return [{ affectedRows: 0 }, undefined];
      if (sql.includes("FROM dose_occurrences")) return [[{ id: 1 }], undefined];
      if (sql.includes("SET dispatch_started_at")) {
        const id = Number(values[2]);
        if (started.has(id) || outcomes.get(id) !== "CLAIMED") return [{ affectedRows: 0 }, undefined];
        started.add(id);
        return [{ affectedRows: 1 }, undefined];
      }
      if (sql.startsWith("UPDATE push_delivery_attempts SET outcome=?")) {
        outcomes.set(Number(values[4]), String(values[0]));
        return [{ affectedRows: 1 }, undefined];
      }
      throw new Error(`Unexpected queue SQL ${sql}`);
    },
    beginTransaction: async () => {}, commit: async () => {}, rollback: async () => {}, end: async () => {}
  };
  const env: any = { ...fixture.env, TEST_DB_FACTORY: async () => db,
    REMINDER_DISPATCH_QUEUE: { send: async (job: any) => { queued.push(job); } } };
  const originalFetch = globalThis.fetch;
  const endpoints: string[] = [];
  try {
    globalThis.fetch = async (input: any) => {
      endpoints.push(String(input));
      return new Response(null, { status: 201 });
    };
    await worker.sendDoseNotification(env, db, dose);
    assert.equal(queued.length, 2);
    assert.equal(endpoints.length, 0, "the Cron invocation must not encrypt or send push");
    for (const job of queued) {
      assert.deepEqual(Object.keys(job).sort(), ["claim", "kind", "occurrenceId", "subscriptionId"].sort());
      const message = { body: job, ack: () => {}, retry: () => { throw new Error("unexpected retry"); } };
      await worker.queue({ messages: [message] } as any, env);
    }
    assert.equal(endpoints.length, 2);
    assert.equal(outcomes.get(17), "SENT");
    assert.equal(outcomes.get(22), "SENT");
    const stale = { body: queued[0], ack: () => {}, retry: () => {} };
    await worker.queue({ messages: [stale] } as any, env);
    assert.equal(endpoints.length, 2, "replaying a queued message cannot send twice");
  } finally { globalThis.fetch = originalFetch; }
});

test("water sends one queued job per active device and never repeats a delivered slot", async () => {
  const fixture = await webPushFixture();
  const realDate = globalThis.Date;
  const fixedNow = Date.parse("2026-06-01T09:00:00Z");
  (globalThis as any).Date = class extends realDate {
    constructor(value?: any) { super(value === undefined ? fixedNow : value); }
    static now() { return fixedNow; }
  };
  const queued: any[] = [];
  const states = new Map<number, string>();
  const started = new Set<number>();
  const endpoints: string[] = [];
  const originalFetch = globalThis.fetch;
  const subscriptions = [17, 22].map(id => ({ id, user_id: 3,
    subscription_data: JSON.stringify({ ...fixture.subscription, endpoint: `https://push.example.test/device-${id}` }) }));
  const db: any = { end: async () => {}, query: async (sql: string, values: unknown[] = []) => {
    if (sql.includes("SET outcome='FAILED',") && sql.includes("lease_expires_at<=")) return [{ affectedRows: 0 }, undefined];
    if (sql.includes("FROM water_intake_preferences p JOIN users u")) return [[{
      user_id: 3, daily_goal_ml: 1800, clinician_limit: 0, reminders_enabled: 1,
      interval_minutes: 120, wake_start: "07:00", wake_end: "22:00",
      quiet_start: "22:00", quiet_end: "07:00", paused_local_date: null, time_zone: "UTC"
    }], undefined];
    if (sql.includes("FROM water_intake_entries")) return [[{ user_id: 3, local_date: "2026-06-01", totalMl: 0 }], undefined];
    if (sql.includes("FROM push_subscriptions"))
      return [sql.includes("AND id=?") ? subscriptions.filter(sub => sub.id === Number(values.at(-1))) : subscriptions, undefined];
    if (sql.includes("INSERT IGNORE INTO water_reminder_dispatches")) {
      const id = Number(values[0]);
      if (states.has(id)) return [{ affectedRows: 0 }, undefined];
      states.set(id, "CLAIMED");
      return [{ affectedRows: 1 }, undefined];
    }
    if (sql.includes("SET outcome='CLAIMED',attempt_count")) return [{ affectedRows: 0 }, undefined];
    if (sql.includes("UPDATE water_reminder_dispatches d")) {
      const id = Number(values[1]);
      if (started.has(id) || states.get(id) !== "CLAIMED") return [{ affectedRows: 0 }, undefined];
      started.add(id);
      return [{ affectedRows: 1 }, undefined];
    }
    if (sql.includes("SET outcome=?,provider_status=?")) {
      states.set(Number(values[5]), String(values[0]));
      return [{ affectedRows: 1 }, undefined];
    }
    throw new Error(`Unexpected water queue SQL ${sql}`);
  } };
  const env: any = { ...fixture.env, TEST_DB_FACTORY: async () => db,
    REMINDER_DISPATCH_QUEUE: { send: async (job: any) => { queued.push(job); } } };
  try {
    globalThis.fetch = async (input: any) => {
      endpoints.push(String(input));
      return new Response(null, { status: 201 });
    };
    await worker.processWaterReminders(env, new realDate(fixedNow));
    assert.equal(queued.length, 2);
    assert.equal(endpoints.length, 0);
    for (const job of queued) {
      assert.deepEqual(Object.keys(job).sort(), ["kind", "userId", "subscriptionId", "localDate", "slot"].sort());
      await worker.queue({ messages: [{ body: job, ack: () => {}, retry: () => { throw new Error("unexpected retry"); } }] } as any, env);
    }
    assert.equal(endpoints.length, 2);
    assert.equal(states.get(17), "SENT");
    assert.equal(states.get(22), "SENT");
    await worker.queue({ messages: [{ body: queued[0], ack: () => {}, retry: () => {} }] } as any, env);
    assert.equal(endpoints.length, 2);
  } finally {
    globalThis.fetch = originalFetch;
    globalThis.Date = realDate;
  }
});
