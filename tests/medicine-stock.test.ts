import test from "node:test";
import assert from "node:assert/strict";
import { addCalendarDays, estimateStockExhaustion, parseTrackingInput, reminderTarget, deductTakenStock, changeStock } from "../cloudflare-worker/medicine-stock.ts";
import { prescriptionCourse } from "../cloudflare-worker/prescription-course.ts";

test("stock is optional; invalid or incompatible stock is rejected", () => {
  const base = { startDate: "2026-12-01", endDate: "2026-12-30", times: ["08:00", "21:00"] };
  const skipped = parseTrackingInput({}, "1 tablet", base.startDate, base.endDate, base.times);
  assert.equal(skipped.value?.enabled, false);
  assert.equal(skipped.value?.initialQuantity, null);
  assert.equal(skipped.value?.courseEndDate, null);
  const courseOnly = parseTrackingInput({ courseEndDate: "2026-12-30" }, "1 tablet", base.startDate, base.endDate, base.times);
  assert.equal(courseOnly.value?.courseEndDate, "2026-12-30");
  assert.match(parseTrackingInput({ stock: { enabled: true, initialQuantity: -1, unit: "TABLET", quantityPerDose: 1 } }, "1 tablet", base.startDate, base.endDate, base.times).error!, /positive stock/);
  assert.match(parseTrackingInput({ stock: { enabled: true, initialQuantity: 30, unit: "ML", quantityPerDose: 1 } }, "1 tablet", base.startDate, base.endDate, base.times).error!, /compatible/);
  assert.equal(parseTrackingInput({ stock: { enabled: true, initialQuantity: 30, unit: "TABLET", quantityPerDose: 1 } }, "1 tablet", base.startDate, base.endDate, base.times).value?.initialQuantity, 30);
});

test("prescription duration preserves explicit dates and never invents a course", () => {
  assert.deepEqual(prescriptionCourse({}), { durationDays: null, startDate: null, endDate: null, ambiguous: false });
  assert.equal(prescriptionCourse({ duration: "one month" }).durationDays, null);
  assert.equal(prescriptionCourse({ duration: "1 month", durationDays: 30 }).durationDays, null);
  assert.deepEqual(prescriptionCourse({ duration: "2 months", startDate: "2026-12-01" }),
    { durationDays: null, startDate: "2026-12-01", endDate: "2027-01-31", ambiguous: true });
  assert.equal(prescriptionCourse({ duration: "2 months", startDate: "2026-12-31" }).endDate, "2027-02-27");
  assert.equal(prescriptionCourse({ duration: "two-month course", startDate: "2026-12-01" }).endDate, "2027-01-31");
  assert.equal(prescriptionCourse({ duration: "2 months", start_date: "2026-12-01" }).startDate, "2026-12-01");
  assert.equal(prescriptionCourse({ duration: "30 days", startDate: "2026-12-01" }).endDate, "2026-12-30");
  assert.equal(prescriptionCourse({ durationDays: 5, startDate: "2028-02-27" }).endDate, "2028-03-02");
  assert.deepEqual(prescriptionCourse({ durationDays: 5, startDate: "2026-12-01", endDate: "2026-12-08" }),
    { durationDays: 5, startDate: "2026-12-01", endDate: "2026-12-08", ambiguous: true });
  assert.equal(addCalendarDays("2026-12-30", 7), "2027-01-06");
});

test("stock exhaustion uses future schedule slots and each slot's actual quantity", () => {
  const base = { remaining: 20, startDate: "2026-12-01", endDate: "2026-12-30", today: "2026-12-01", nowTime: "07:00" };
  assert.equal(estimateStockExhaustion({ ...base, times: ["08:00"], quantityPerDose: 1 }), "2026-12-20");
  assert.equal(estimateStockExhaustion({ ...base, times: ["08:00", "21:00"], quantityPerDose: 1 }), "2026-12-10");
  assert.equal(estimateStockExhaustion({ ...base, remaining: 3, times: ["08:00", "21:00"], quantityByTime: { "08:00": 1, "21:00": 2 } }), "2026-12-01");
  assert.equal(estimateStockExhaustion({ ...base, times: ["08:00"], quantityPerDose: null }), null);
  assert.equal(estimateStockExhaustion({ ...base, times: ["08:00"], quantityPerDose: 1, prn: true }), null);
  assert.equal(estimateStockExhaustion({ ...base, remaining: 1, nowTime: "17:00", times: ["09:00", "21:00"], quantityPerDose: 1 }), "2026-12-01");
});

test("reminder chooses earlier reliable date exactly seven calendar days prior", () => {
  assert.deepEqual(reminderTarget("2026-12-30", "2026-12-27"), { date: "2026-12-27", reason: "STOCK", dueDate: "2026-12-20" });
  assert.deepEqual(reminderTarget("2026-12-30", null), { date: "2026-12-30", reason: "COURSE", dueDate: "2026-12-23" });
  assert.equal(reminderTarget(null, null), null);
});

test("only a completed occurrence deducts once; missed and skipped paths never call deduction", async () => {
  let balance = 3;
  const seen = new Set<string>();
  const db = { async query(sql: string, values: any[] = []): Promise<[any, unknown]> {
    if (sql.startsWith("SELECT quantity")) return [[{ quantity: balance, quantity_per_dose: 1, quantity_by_time: null }], null];
    if (sql.includes("INSERT IGNORE INTO medicine_stock_transactions")) {
      const key = values[3];
      if (seen.has(key)) return [{ affectedRows: 0 }, null];
      seen.add(key); return [{ affectedRows: 1 }, null];
    }
    if (sql.startsWith("UPDATE medicine_tracking")) { balance = values[0]; return [{ affectedRows: 1 }, null]; }
    throw new Error(sql);
  } };
  assert.equal(await deductTakenStock(db, 1, 2, null, "08:00"), false);
  assert.equal(await deductTakenStock(db, 1, 2, 99, "08:00"), true);
  assert.equal(await deductTakenStock(db, 1, 2, 99, "08:00"), false);
  assert.equal(balance, 2);
});

test("a per-time dose quantity overrides the common dose quantity", async () => {
  let balance = 5;
  const db = { async query(sql: string, values: any[] = []): Promise<[any, unknown]> {
    if (sql.startsWith("SELECT quantity")) return [[{ quantity: balance, quantity_per_dose: 1, quantity_by_time: '{"21:00":2}' }], null];
    if (sql.includes("INSERT IGNORE INTO medicine_stock_transactions")) return [{ affectedRows: 1 }, null];
    if (sql.startsWith("UPDATE medicine_tracking")) { balance = values[0]; return [{ affectedRows: 1 }, null]; }
    throw new Error(sql);
  } };
  assert.equal(await deductTakenStock(db, 1, 2, 101, "21:00"), true);
  assert.equal(balance, 3);
});

test("refill and manual correction record a new cycle and supersede pending notices", async () => {
  let balance = 2, cycle = 1, remindersSuperseded = 0;
  const events = new Map<string, any>();
  const db = { async query(sql: string, values: any[] = []): Promise<[any, unknown]> {
    if (sql.startsWith("SELECT quantity")) return [[{ quantity: balance, unit: "TABLET", cycle }], null];
    if (sql.includes("INSERT IGNORE INTO medicine_stock_transactions")) {
      const key = values[3]; if (events.has(key)) return [{ affectedRows: 0 }, null];
      events.set(key, { kind: values[2], delta: values[4], resulting_quantity: values[5], local_date: values[6], reason: values[7] });
      return [{ affectedRows: 1 }, null];
    }
    if (sql.startsWith("SELECT kind")) return [[events.get(values[1])], null];
    if (sql.startsWith("UPDATE medicine_tracking")) { balance = values[0]; cycle++; return [{ affectedRows: 1 }, null]; }
    if (sql.startsWith("UPDATE medicine_refill_reminders")) { remindersSuperseded++; return [{ affectedRows: 1 }, null]; }
    throw new Error(sql);
  } };
  const base = { userId: 1, medicationId: 2, unit: "TABLET", localDate: "2026-12-14", reason: null };
  assert.deepEqual(await changeStock(db, { ...base, kind: "REFILL", amount: 10, idempotencyKey: "refill-001" }), { quantity: 12, duplicate: false });
  assert.deepEqual(await changeStock(db, { ...base, kind: "REFILL", amount: 10, idempotencyKey: "refill-001" }), { quantity: 12, duplicate: true });
  assert.deepEqual(await changeStock(db, { ...base, kind: "ADJUST", amount: 5, reason: "Counted tablets", idempotencyKey: "adjust-001" }), { quantity: 5, duplicate: false });
  assert.equal(balance, 5); assert.equal(cycle, 3); assert.equal(remindersSuperseded, 2);
});
