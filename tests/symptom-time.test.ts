import test from "node:test";
import assert from "node:assert/strict";
import { formatWallDateTime, wallTimeToIso } from "../DoseBuddy_frontend/symptom-time.js";

test("wall-clock entry uses the saved Asia/Kolkata zone and round-trips", () => {
  const iso = wallTimeToIso("2026-12-09T21:00", "Asia/Kolkata");
  assert.equal(iso, "2026-12-09T15:30:00.000Z");
  assert.equal(formatWallDateTime(iso, "Asia/Kolkata"), "2026-12-09T21:00");
});

test("wall-clock conversion rejects DST gaps and selects the earlier repeated time", () => {
  assert.throws(() => wallTimeToIso("2026-03-08T02:30", "America/New_York"), /does not exist/);
  assert.equal(wallTimeToIso("2026-11-01T01:30", "America/New_York"), "2026-11-01T05:30:00.000Z");
});

test("wall-clock conversion rejects malformed calendar values and zones", () => {
  assert.throws(() => wallTimeToIso("2026-02-30T10:00", "UTC"), /valid start date/);
  assert.throws(() => wallTimeToIso("2026-12-09T10:00", "Bad/Zone"), /invalid/);
});
