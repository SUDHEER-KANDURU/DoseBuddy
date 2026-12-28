import test from "node:test";
import assert from "node:assert/strict";
import { addLocalDays, canonicalTimeZone, doseDeadlineReached, dueOccurrencesAtInstant, isDateInMedicationRange, occurrenceForInstant, occurrencesThroughInstant, resolveLocalOccurrence, zonedParts } from "../cloudflare-worker/scheduling.ts";

test("morning, afternoon, evening and night doses remain due across delayed Cron runs", () => {
  for (const time of ["08:00", "15:00", "21:00", "23:00"]) {
    const row = { time_zone: "Asia/Kolkata", time_str: time, start_date: "2026-12-23", end_date: "2026-12-23" };
    const scheduled = resolveLocalOccurrence("2026-12-23", time, row.time_zone);
    const late = new Date(scheduled.getTime() + 7 * 60_000);
    assert.equal(occurrencesThroughInstant([row], late).find(item => item.localDate === "2026-12-23")?.eventType, "REMINDER", time);
    const pastGrace = new Date(scheduled.getTime() + 60 * 60_000);
    assert.equal(occurrencesThroughInstant([row], pastGrace).find(item => item.localDate === "2026-12-23")?.eventType, "MISSED", time);
  }
});
import worker from "../cloudflare-worker/index.ts";
import { webPushFixture } from "./web-push-fixture.ts";

test("local and UTC dates remain explicit across midnight", () => {
  assert.equal(zonedParts(new Date("2026-10-10T23:59:00Z"), "Asia/Kolkata").date, "2026-10-11");
  assert.equal(zonedParts(new Date("2026-10-11T00:01:00Z"), "America/Los_Angeles").date, "2026-10-10");
  assert.equal(zonedParts(new Date("2026-01-01T10:00:00Z"), "Pacific/Kiritimati").date, "2026-01-02");
});

test("medication range uses the user's local calendar", () => {
  const occurrence = occurrenceForInstant(new Date("2026-10-10T18:31:00Z"), "Asia/Kolkata", "08:00", "2026-10-11", "2026-10-11");
  assert.equal(occurrence?.localDate, "2026-10-11");
  assert.equal(occurrence?.scheduledAtUtc.toISOString(), "2026-10-11T02:30:00.000Z");
  assert.equal(isDateInMedicationRange("2026-10-10", "2026-10-11", "2026-10-12"), false);
  assert.equal(isDateInMedicationRange("2026-10-12", "2026-10-11", "2026-10-12"), true);
  assert.equal(addLocalDays("2026-12-31", 1), "2027-01-01");
});

test("scheduled reminder queues start independently so slow medicine delivery cannot starve water", async () => {
  let releaseDue!: () => void;
  const dueHold = new Promise<void>(resolve => { releaseDue = resolve; });
  const started = new Set<string>();
  const fakeWorker = {
    processDueReminders: async () => { started.add("dose"); await dueHold; },
    processMissedDoses: async () => { started.add("missed"); },
    processEmergencyRetries: async () => { started.add("emergency"); },
    processWaterReminders: async () => { started.add("water"); }
  };
  const scheduled = worker.scheduled as any;
  const run = scheduled.call(fakeWorker, {}, {}, {});
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual([...started].sort(), ["dose", "emergency", "missed", "water"]);
  releaseDue();
  await run;
});

test("22:00 local scheduling converts across UTC date boundaries", () => {
  assert.equal(resolveLocalOccurrence("2026-01-15", "22:00", "America/New_York").toISOString(), "2026-01-16T03:00:00.000Z");
  assert.equal(dueOccurrencesAtInstant([{
    medication_id: 1, time_zone: "America/New_York", time_str: "22:00", start_date: "2026-01-15", end_date: "2026-01-15"
  }], new Date("2026-01-16T03:00:20Z")).length, 1);
});

test("DST gap shifts forward and repeated time chooses earlier instant", () => {
  assert.equal(resolveLocalOccurrence("2026-03-08", "02:30", "America/New_York").toISOString(), "2026-03-08T07:00:00.000Z");
  assert.equal(resolveLocalOccurrence("2026-11-01", "01:30", "America/New_York").toISOString(), "2026-11-01T05:30:00.000Z");
});

test("each dose has an independent one-hour deadline across midnight and DST", () => {
  const morning = resolveLocalOccurrence("2026-12-13", "09:00", "Asia/Kolkata");
  const evening = resolveLocalOccurrence("2026-12-13", "21:00", "Asia/Kolkata");
  const nextDay = resolveLocalOccurrence("2026-12-14", "09:00", "Asia/Kolkata");
  const atTen = new Date("2026-12-13T04:30:00Z").getTime();
  assert.equal(doseDeadlineReached(morning, atTen - 1000), false);
  assert.equal(doseDeadlineReached(morning, atTen), true);
  assert.equal(doseDeadlineReached(evening, atTen), false);
  assert.equal(doseDeadlineReached(nextDay, atTen), false);
  const nearMidnight = resolveLocalOccurrence("2026-12-13", "23:30", "Asia/Kolkata");
  assert.equal(doseDeadlineReached(nearMidnight, resolveLocalOccurrence("2026-12-14", "00:30", "Asia/Kolkata").getTime()), true);
  const gap = resolveLocalOccurrence("2026-03-08", "02:30", "America/New_York");
  assert.equal(doseDeadlineReached(gap, new Date("2026-03-08T07:59:59Z").getTime()), false);
  assert.equal(doseDeadlineReached(gap, new Date("2026-03-08T08:00:00Z").getTime()), true);
});

test("production due selection dispatches DST gaps and only the earlier overlap", () => {
  const row = {
    medication_id: 1,
    time_zone: "America/New_York",
    time_str: "02:30",
    start_date: "2026-01-01",
    end_date: "2026-12-31"
  };
  const gap = dueOccurrencesAtInstant([row], new Date("2026-03-08T07:00:20Z"));
  assert.equal(gap.length, 1);
  assert.equal(gap[0].localDate, "2026-03-08");
  assert.equal(gap[0].scheduledAtUtc.toISOString(), "2026-03-08T07:00:00.000Z");

  const overlapRow = { ...row, time_str: "01:30" };
  assert.equal(dueOccurrencesAtInstant([overlapRow], new Date("2026-11-01T05:30:30Z")).length, 1);
  assert.equal(dueOccurrencesAtInstant([overlapRow], new Date("2026-11-01T06:30:30Z")).length, 0);
  assert.equal(dueOccurrencesAtInstant([{ ...row, start_date: "2026-03-09" }], new Date("2026-03-08T07:00:00Z")).length, 0);
});

test("scheduler reconciliation catches a missed exact Cron minute and respects the grace boundary", () => {
  const row = {
    medication_id: 1,
    time_zone: "Asia/Kolkata",
    time_str: "07:30",
    start_date: "2026-10-14",
    end_date: "2026-10-15"
  };
  const withinGrace = occurrencesThroughInstant([row], new Date("2026-10-14T02:00:59Z"));
  assert.equal(withinGrace.length, 1);
  assert.equal(withinGrace[0].eventType, "REMINDER");
  assert.equal(withinGrace[0].scheduledAtUtc.toISOString(), "2026-10-14T02:00:00.000Z");

  assert.equal(doseDeadlineReached(withinGrace[0].scheduledAtUtc, new Date("2026-10-14T02:59:59Z").getTime()), false);
  assert.equal(doseDeadlineReached(withinGrace[0].scheduledAtUtc, new Date("2026-10-14T03:00:00Z").getTime()), true);
  const pastGrace = occurrencesThroughInstant([row], new Date("2026-10-14T03:00:00Z"));
  assert.equal(pastGrace.length, 1);
  assert.equal(pastGrace[0].eventType, "MISSED");
  assert.equal(pastGrace[0].localDate, "2026-10-14");

  const afterMidnight = occurrencesThroughInstant([{
    ...row, time_str: "23:30", start_date: "2026-10-13", end_date: "2026-10-13"
  }], new Date("2026-10-14T00:30:00Z"));
  assert.equal(afterMidnight.length, 1);
  assert.equal(afterMidnight[0].eventType, "MISSED");
  assert.equal(afterMidnight[0].localDate, "2026-10-13");
});

test("scheduled Worker creates and dispatches a MISSED occurrence after a delayed Cron run", async () => {
  let committed = false;
  const sent: any[] = [];
  const db: any = {
    query: async (sql: string) => {
      if (sql.includes("FROM medications m JOIN medication_times")) return [[{
        medication_id: 11, user_id: 22, medication_name: "Medicine", dosage: "1 tablet",
        start_date: "2026-10-14", end_date: "2026-10-14", schedule_version: 1,
        time_zone: "Asia/Kolkata", time_str: "07:30"
      }], undefined];
      if (sql.startsWith("SELECT medication_id,schedule_version,DATE_FORMAT(local_date")) return [[], undefined];
      if (sql.startsWith("INSERT INTO dose_occurrences")) return [{ insertId: 55, affectedRows: 1 }, undefined];
      if (sql.includes("FROM intake_logs WHERE marker_user_id=?")) return [[], undefined];
      if (sql.startsWith("UPDATE dose_occurrences SET state='MISSED'")) return [{ affectedRows: 1 }, undefined];
      if (sql.startsWith("INSERT INTO intake_logs")) return [{ insertId: 56, affectedRows: 1 }, undefined];
      return [{ affectedRows: 1 }, undefined];
    },
    beginTransaction: async () => { committed = false; },
    commit: async () => { committed = true; },
    rollback: async () => {},
    end: async () => {}
  };
  const mutableWorker: any = worker;
  const originalSend = mutableWorker.sendDoseNotification;
  mutableWorker.sendDoseNotification = async (_env: unknown, _db: unknown, dose: any) => {
    assert.equal(committed, true, "push dispatch must follow the committed MISSED transition");
    sent.push(dose);
  };
  try {
    await worker.processDueReminders({ TEST_DB_FACTORY: async () => db } as any, new Date("2026-10-14T03:00:00Z"));
    assert.equal(sent.length, 1);
    assert.equal(sent[0].occurrence_id, 55);
    assert.equal(sent[0].event_type, "MISSED");
    assert.equal(sent[0].local_date, "2026-10-14");
  } finally {
    mutableWorker.sendDoseNotification = originalSend;
  }
});

test("Worker dispatch path sends a shifted spring-forward occurrence", async () => {
  const fixture = await webPushFixture();
  const originalFetch = globalThis.fetch;
  const originalNow = Date.now;
  Date.now = () => Date.parse("2026-03-08T07:00:20Z");
  let fetches = 0;
  globalThis.fetch = async () => { fetches++; return new Response(null, { status: 201 }); };
  const db: any = {
    query: async (sql: string) => {
      if (sql.includes("FROM medications m JOIN medication_times")) return [[{
        medication_id: 1, user_id: 2, medication_name: "Medicine", dosage: "5mg",
        start_date: "2026-03-08", end_date: "2026-03-08", schedule_version: 1,
        time_zone: "America/New_York", time_str: "02:30"
      }], undefined];
      if (sql.startsWith("SELECT medication_id,schedule_version,DATE_FORMAT(local_date")) return [[], undefined];
      if (sql.includes("FROM intake_logs WHERE marker_user_id=?")) return [[], undefined];
      if (sql.startsWith("INSERT INTO dose_occurrences")) return [{ insertId: 10, affectedRows: 1 }, undefined];
      if (sql.includes("FROM push_subscriptions")) return [[{ id: 3, subscription_data: JSON.stringify(fixture.subscription) }], undefined];
      if (sql.startsWith("INSERT IGNORE")) return [{ affectedRows: 1 }, undefined];
      if (sql.includes("FROM dose_occurrences")) return [[{ id: 10 }], undefined];
      if (sql.startsWith("SELECT id FROM push_delivery_attempts")) return [[{ id: 20 }], undefined];
      return [{ affectedRows: 1 }, undefined];
    },
    beginTransaction: async () => {},
    commit: async () => {},
    rollback: async () => {},
    end: async () => {}
  };
  try {
    await worker.processDueReminders({ ...fixture.env, TEST_DB_FACTORY: async () => db } as any, new Date("2026-03-08T07:00:20Z"));
    assert.equal(fetches, 1);
  } finally {
    globalThis.fetch = originalFetch;
    Date.now = originalNow;
  }
});

test("due REMINDER discovered by the scheduler, accepted by the provider, finalizes SENT (cases 1, 3, 4)", async () => {
  for (const status of [201, 200]) {
    const fixture = await webPushFixture();
    const originalFetch = globalThis.fetch;
    const originalNow = Date.now;
    Date.now = () => Date.parse("2026-10-14T02:00:30Z");
    let fetches = 0;
    globalThis.fetch = async () => { fetches++; return new Response(null, { status }); };
    const outcomes: string[] = [];
    let occurrenceUpserted = false;
    const db: any = {
      query: async (sql: string, values: unknown[] = []) => {
        if (sql.includes("FROM medications m JOIN medication_times")) return [[{
          medication_id: 1, user_id: 2, medication_name: "Medicine", dosage: "5mg",
          start_date: "2026-10-14", end_date: "2026-10-14", schedule_version: 1,
          time_zone: "Asia/Kolkata", time_str: "07:30"
        }], undefined];
        if (sql.startsWith("SELECT medication_id,schedule_version,DATE_FORMAT(local_date")) return [[], undefined];
        if (sql.includes("FROM intake_logs WHERE marker_user_id=?")) return [[], undefined];
        if (sql.startsWith("INSERT INTO dose_occurrences")) { occurrenceUpserted = true; return [{ insertId: 42, affectedRows: 1 }, undefined]; }
        if (sql.includes("FROM push_subscriptions")) return [[{ id: 7, subscription_data: JSON.stringify(fixture.subscription) }], undefined];
        if (sql.startsWith("INSERT IGNORE")) return [{ affectedRows: 1 }, undefined];
        // upsertOccurrence probes for an existing row first; return none so the INSERT path runs.
        if (sql.includes("SELECT id FROM dose_occurrences")) return [[], undefined];
        // revalidation query (occurrenceIsCurrent, SELECT o.id ...) → occurrence is current.
        if (sql.includes("SELECT o.id")) return [[{ id: 42 }], undefined];
        if (sql.includes("SET dispatch_started_at")) return [{ affectedRows: 1 }, undefined];
        if (sql.includes("SET outcome=?")) { outcomes.push(String(values[0])); return [{ affectedRows: 1 }, undefined]; }
        return [{ affectedRows: 1 }, undefined];
      },
      beginTransaction: async () => {}, commit: async () => {}, rollback: async () => {}, end: async () => {}
    };
    try {
      // Within the 60s grace window after 07:30 Asia/Kolkata (02:00 UTC) → REMINDER.
      await worker.processDueReminders({ ...fixture.env, TEST_DB_FACTORY: async () => db } as any, new Date("2026-10-14T02:00:30Z"));
      assert.equal(fetches, 1, `exactly one provider request for status ${status}`);
      assert.equal(occurrenceUpserted, true, "the due occurrence is upserted");
      assert.deepEqual(outcomes, ["SENT"], `2xx (${status}) finalizes SENT`);
    } finally {
      globalThis.fetch = originalFetch;
      Date.now = originalNow;
    }
  }
});

test("a dose near midnight keeps its local calendar date across the UTC boundary (case 2)", () => {
  // 23:30 Asia/Kolkata on 2026-10-13 is 18:00 UTC on 2026-10-13; observed just after
  // the local day has effectively elapsed but while the UTC instant stays on the 13th,
  // and again once UTC has rolled into the 14th. The local_date must remain 2026-10-13.
  assert.equal(zonedParts(new Date("2026-10-13T18:00:00Z"), "Asia/Kolkata").date, "2026-10-13");
  const row = { medication_id: 1, time_zone: "Asia/Kolkata", time_str: "23:30", start_date: "2026-10-13", end_date: "2026-10-13" };
  const afterUtcMidnight = occurrencesThroughInstant([row], new Date("2026-10-14T00:05:00Z"));
  assert.equal(afterUtcMidnight.length, 1);
  assert.equal(afterUtcMidnight[0].localDate, "2026-10-13", "local date stays on the 13th even though UTC is the 14th");
});

test("scheduler work stays bounded for a representative same-zone schedule volume", () => {
  const rows = Array.from({ length: 10_000 }, (_, index) => ({
    medication_id: index + 1,
    time_zone: "UTC",
    time_str: `${String(Math.floor(index % 1_440 / 60)).padStart(2, "0")}:${String(index % 60).padStart(2, "0")}`,
    start_date: "2026-01-01",
    end_date: "2026-12-31"
  }));
  const started = performance.now();
  const due = dueOccurrencesAtInstant(rows, new Date("2026-06-01T12:00:20Z"));
  const elapsed = performance.now() - started;
  assert.equal(due.length, 7);
  assert.ok(elapsed < 1_000, `10,000 schedules took ${elapsed.toFixed(1)}ms`);
});

test("IANA zones are validated and canonicalized", () => {
  assert.equal(canonicalTimeZone("Asia/Kolkata"), "Asia/Calcutta");
  assert.equal(canonicalTimeZone("not/a-zone"), null);
  assert.equal(canonicalTimeZone(""), null);
});


test("new or rescheduled 9 AM dose at 5 PM never backfills a reminder or missed alert", () => {
  const row = {time_zone: "Asia/Kolkata", time_str: "09:00", start_date: "2026-12-05", end_date: "2026-12-09", schedule_effective_at: "2026-12-05 11:30:00"};
  assert.deepEqual(occurrencesThroughInstant([row], new Date("2026-12-05T11:30:00Z")), []);
  assert.deepEqual(occurrencesThroughInstant([row], new Date("2026-12-05T18:00:00Z")), []);
  const future = {...row, time_str: "18:00"};
  assert.equal(occurrencesThroughInstant([future], new Date("2026-12-05T12:30:00Z")).length, 1);
  assert.equal(occurrencesThroughInstant([future], new Date("2026-12-05T12:59:00Z"))[0].eventType, "REMINDER");
  assert.equal(occurrencesThroughInstant([future], new Date("2026-12-05T13:30:00Z"))[0].eventType, "MISSED");
  assert.deepEqual(occurrencesThroughInstant([{...row, schedule_effective_at: "invalid"}], new Date("2026-12-05T18:00:00Z")), []);
});

test("five inclusive days generate five daily occurrences", () => {
  const row = {time_zone: "Asia/Kolkata", time_str: "09:00", start_date: "2028-02-27", end_date: "2028-03-02"};
  let count = 0;
  for (let day = 0; day < 7; day++) {
    const date = addLocalDays(row.start_date, day);
    count += dueOccurrencesAtInstant([row], resolveLocalOccurrence(date, row.time_str, row.time_zone)).length;
  }
  assert.equal(count, 5);
});
