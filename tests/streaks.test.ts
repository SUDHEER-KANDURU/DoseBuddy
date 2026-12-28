import test from "node:test";
import assert from "node:assert/strict";
import { calculateStreak, type DayCounts } from "../cloudflare-worker/streaks.ts";

const now = Date.parse("2026-12-16T06:00:00Z");
const day = (localDate: string, state: "TAKEN" | "MISSED" | "SKIPPED" | "PENDING", total = 1): DayCounts => ({
  localDate, total, taken: state === "TAKEN" ? total : 0, missed: state === "MISSED" ? 1 : 0,
  skipped: state === "SKIPPED" ? 1 : 0, pending: state === "PENDING" ? total : 0
});

test("perfect days build current and best streaks across more than seven days", () => {
  const days = Array.from({ length: 9 }, (_, i) => day(`2026-12-${String(i + 7).padStart(2, "0")}`, "TAKEN"));
  const result = calculateStreak(days, "UTC", now);
  assert.equal(result.currentStreak, 9);
  assert.equal(result.longestStreak, 9);
  assert.equal(result.perfectDaysThisWeek, 2);
  assert.equal(result.allBadges.find(b => b.key === "week_warrior")?.unlocked, true);
});

test("pending today preserves yesterday, while missed or skipped today breaks current streak", () => {
  const previous = [day("2026-12-13", "TAKEN"), day("2026-12-14", "TAKEN"), day("2026-12-15", "TAKEN")];
  assert.equal(calculateStreak([...previous, day("2026-12-16", "PENDING")], "UTC", now).currentStreak, 3);
  assert.equal(calculateStreak([...previous, day("2026-12-16", "MISSED")], "UTC", now).currentStreak, 0);
  assert.equal(calculateStreak([...previous, day("2026-12-16", "SKIPPED")], "UTC", now).currentStreak, 0);
  assert.equal(calculateStreak(previous, "UTC", now).currentStreak, 3);
});

test("gaps and non-perfect days break runs but preserve historic best", () => {
  const result = calculateStreak([day("2026-12-09", "TAKEN"), day("2026-12-10", "TAKEN"), day("2026-12-11", "TAKEN"),
    day("2026-12-12", "MISSED"), day("2026-12-14", "TAKEN"), day("2026-12-15", "TAKEN")], "UTC", now);
  assert.equal(result.currentStreak, 2);
  assert.equal(result.longestStreak, 3);
  assert.equal(result.weekDays[0].date, "2026-12-14");
  assert.equal(result.weekDays[3].state, "future");
  assert.equal(result.perfectDaysThisWeek, 2);
});

test("a missing date between evidenced days is unknown rather than credited", () => {
  const result = calculateStreak([day("2026-12-14", "TAKEN"), day("2026-12-16", "TAKEN")], "UTC", now);
  assert.equal(result.currentStreak, 1);
  assert.equal(result.longestStreak, 1);
  assert.equal(result.weekDays[1].state, "unknown");
});

test("new users, unscheduled days and future rows never fabricate progress", () => {
  const empty = calculateStreak([], "UTC", now);
  assert.equal(empty.currentStreak, 0);
  assert.equal(empty.longestStreak, 0);
  assert.equal(empty.unlockedBadges.length, 0);
  assert.equal(calculateStreak([day("2026-12-17", "TAKEN")], "UTC", now).perfectDaysThisWeek, 0);
});

test("a day becomes perfect only after every scheduled dose is taken", () => {
  const partial: DayCounts = { localDate: "2026-12-16", total: 2, taken: 1, missed: 0, skipped: 0, pending: 1 };
  const before = calculateStreak([partial], "UTC", now);
  assert.equal(before.currentStreak, 0);
  assert.equal(before.unlockedBadges.length, 0);
  const after = calculateStreak([{ ...partial, taken: 2, pending: 0 }], "UTC", now);
  assert.equal(after.currentStreak, 1);
  assert.equal(after.allBadges.find(b => b.key === "first_day")?.unlocked, true);
});

test("earned achievements persist and are not duplicated on recalculation", () => {
  const first = calculateStreak([day("2026-12-15", "TAKEN")], "UTC", now);
  const second = calculateStreak([], "UTC", now, first.earnedKeys);
  assert.deepEqual(second.earnedKeys, ["first_day"]);
  assert.equal(second.unlockedBadges.length, 1);
});

test("unverifiable historical doses never earn a perfect day", () => {
  const uncertain = { ...day("2026-12-15", "TAKEN"), total: 2, unknown: 1 };
  const result = calculateStreak([day("2026-12-14", "TAKEN"), uncertain], "UTC", now);
  assert.equal(result.currentStreak, 0);
  assert.equal(result.longestStreak, 1);
  assert.equal(result.weekDays[1].state, "unknown");
  assert.equal(result.perfectDaysThisWeek, 1);
});

test("local date and week follow saved timezone through DST and midnight", () => {
  const instant = Date.parse("2026-03-09T02:00:00Z");
  const ny = calculateStreak([day("2026-03-08", "TAKEN")], "America/New_York", instant);
  const tokyo = calculateStreak([day("2026-03-09", "TAKEN")], "Asia/Tokyo", instant);
  assert.equal(ny.today, "2026-03-08");
  assert.equal(ny.currentStreak, 1);
  assert.equal(tokyo.today, "2026-03-09");
  assert.equal(tokyo.currentStreak, 1);
});
