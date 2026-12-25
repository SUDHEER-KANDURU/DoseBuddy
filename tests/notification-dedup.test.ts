import test from "node:test";
import assert from "node:assert/strict";
import { canonicalDoseTag as workerTag, buildDoseNotificationPayload, reminderExpiresAt, reminderTtlSeconds } from "../cloudflare-worker/notification-delivery.ts";

const { canonicalDoseTag: frontendTag } = await import("../DoseBuddy_frontend/dose-tag.js");

const dose = { medicationName: "Medicine", dosage: "5mg" };
const base = { occurrenceId: 1, medicationId: 2, userId: 3, localDate: "2026-10-11", localTime: "08:00" };

test("foreground and background paths produce a byte-identical canonical tag (case 8)", () => {
  const tag = workerTag(3, 2, "2026-10-11", "08:00");
  assert.equal(tag, "dose-3-2-2026-10-11-0800");
  assert.equal(frontendTag(3, 2, "2026-10-11", "08:00"), tag);
});

test("canonical tag is schedule-version independent", () => {
  const v7 = buildDoseNotificationPayload({ ...base, scheduleVersion: 7, eventType: "REMINDER" }, dose);
  const v9 = buildDoseNotificationPayload({ ...base, scheduleVersion: 9, eventType: "REMINDER" }, dose);
  assert.equal(v7.tag, v9.tag);
  assert.equal(v7.tag, frontendTag(3, 2, "2026-10-11", "08:00"));
});

test("canonical tag is event-type independent", () => {
  const reminder = buildDoseNotificationPayload({ ...base, scheduleVersion: 7, eventType: "REMINDER" }, dose);
  const missed = buildDoseNotificationPayload({ ...base, scheduleVersion: 7, eventType: "MISSED" }, dose);
  assert.equal(reminder.tag, missed.tag);
  assert.equal(reminder.tag, frontendTag(3, 2, "2026-10-11", "08:00"));
});

test("ledger identity (doseId) still carries the schedule-version event id", () => {
  const reminder = buildDoseNotificationPayload({ ...base, scheduleVersion: 7, eventType: "REMINDER" }, dose);
  const missed = buildDoseNotificationPayload({ ...base, scheduleVersion: 7, eventType: "MISSED" }, dose);
  assert.equal(reminder.data.doseId, "REMINDER:3:2:7:2026-10-11:08:00");
  assert.equal(missed.data.doseId, "MISSED:3:2:7:2026-10-11:08:00");
  // The internal event id keeps scheduleVersion; only the OS tag dropped it.
  assert.ok(reminder.data.doseId.includes(":7:"));
  assert.ok(!reminder.tag.includes("7"));
});

test("a snoozed reminder gets one new delivery identity without changing the dose tag", () => {
  const original = buildDoseNotificationPayload({ ...base, scheduleVersion: 7, eventType: "REMINDER" }, dose);
  const snoozed = buildDoseNotificationPayload({ ...base, scheduleVersion: 7, eventType: "REMINDER", snoozeUntil: "2026-10-11T08:15:00.000Z" }, dose);
  const repeated = buildDoseNotificationPayload({ ...base, scheduleVersion: 7, eventType: "REMINDER", snoozeUntil: "2026-10-11T08:15:00.000Z" }, dose);
  assert.notEqual(snoozed.data.doseId, original.data.doseId);
  assert.equal(snoozed.data.doseId, repeated.data.doseId);
  assert.equal(snoozed.tag, original.tag);
});

test("colon is stripped from HH:MM regardless of a passed-in longer time string", () => {
  assert.equal(workerTag(3, 2, "2026-10-11", "08:00:00"), "dose-3-2-2026-10-11-0800");
  assert.equal(frontendTag(3, 2, "2026-10-11", "08:00:00"), "dose-3-2-2026-10-11-0800");
});


test("reminder and missed-dose pushes include the scheduled medicine details and bounded expiry", () => {
  for (const eventType of ["REMINDER", "MISSED"] as const) {
    const payload = buildDoseNotificationPayload({...base, scheduleVersion:1, eventType}, {medicationName:"Private medicine", dosage:"Private dosage"});
    if (eventType === "REMINDER") assert.equal(payload.body, "Private medicine — Private dosage. Your scheduled dose is due at 8:00 AM.");
    else assert.match(payload.body, /Private medicine.*Private dosage.*8:00 AM.*2026-10-11/);
    assert.ok(payload.expiresAt > Date.now());
    assert.ok(payload.expiresAt <= Date.now() + (eventType === "REMINDER" ? 1800000 : 86400000));
  }
});

test("delayed Cron reminder TTL ends at the dose deadline, not 30 minutes after dispatch", () => {
  const scheduledAtUtc = "2026-10-11T08:00:00.000Z";
  const event = { ...base, scheduleVersion: 1, eventType: "REMINDER" as const, scheduledAtUtc };
  const now = Date.parse(scheduledAtUtc) + 55 * 60_000;
  assert.equal(reminderExpiresAt(event, now), Date.parse(scheduledAtUtc) + 60 * 60_000);
  assert.equal(reminderTtlSeconds(event, now), 5 * 60);
  assert.equal(reminderTtlSeconds(event, Date.parse(scheduledAtUtc) + 60 * 60_000), 0);
});

test("snoozed reminder expiry follows the snooze action window", () => {
  const scheduledAtUtc = "2026-10-11T08:00:00.000Z";
  const snoozeUntil = "2026-10-11T08:30:00.000Z";
  const event = { ...base, scheduleVersion: 1, eventType: "REMINDER" as const, scheduledAtUtc, snoozeUntil };
  const now = Date.parse("2026-10-11T09:20:00.000Z");
  assert.equal(reminderExpiresAt(event, now), Date.parse("2026-10-11T09:30:00.000Z"));
  assert.equal(reminderTtlSeconds(event, now), 10 * 60);
});
