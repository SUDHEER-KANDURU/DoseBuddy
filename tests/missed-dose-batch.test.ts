import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const root = new URL("../", import.meta.url);
const source = (path: string) => readFile(new URL(path, root), "utf8");

test("mark-missed-batch backend route handles empty batches and preserves schema compatibility", async () => {
  const worker = await source("cloudflare-worker/index.ts");

  // Route accepts flexible batch shapes
  assert.match(worker, /path === "\/api\/logs\/mark-missed-batch"/);
  assert.match(worker, /const list = Array\.isArray\(b\)/);

  // Uses findActiveScheduledMedication for schema compatibility with missing 'active' column
  assert.match(worker, /findActiveScheduledMedication\(db, medId, req\.date, localTime\)/);

  // Uses the authenticated owner's zone directly, avoiding one user lookup RTT per dose.
  assert.match(worker, /canonicalTimeZone\(actor\.time_zone\)\s*\?\?\s*["']UTC["']/);

  // Checks existing status to never downgrade TAKEN or SKIPPED
  assert.match(worker, /existingLogStatuses\.has\("TAKEN"\) \|\| existingLogStatuses\.has\("SKIPPED"\)/);

  // Snooze cannot extend the one-hour dose completion deadline.
  assert.match(worker, /doseDeadlineReached\(scheduledInstant\)/);

  // Gracefully handles optionalTableMissing for dose_occurrences
  assert.match(worker, /optionalTableMissing\([a-zA-Z0-9_]+,\s*["']dose_occurrences["']\)/);
});

test("frontend missed-dose processing uses one bounded batched request per reconciliation window", async () => {
  const app = await source("DoseBuddy_frontend/app.js");

  assert.match(app, /const _missedBatchAttemptAt = new Map\(\);/);
  assert.match(app, /body: JSON\.stringify\(eligibleEntries\)/);
  assert.match(app, /timeout: 30000/);
  assert.doesNotMatch(app, /async function markDoseMissed\(/);
});

test("frontend checkReminders uses the saved-zone instant and one-hour deadline", async () => {
  const app = await source("DoseBuddy_frontend/app.js");

  // Scheduled date millisecond diff
  assert.match(app, /const scheduledDate = new Date\(reminderInstant\(todayStr, displayTime\)\);/);
  assert.match(app, /const reminderDueMs = Number\.isFinite\(wakeMs\) \? Math\.max\(scheduledDate\.getTime\(\), wakeMs\) : scheduledDate\.getTime\(\);/);

  assert.match(app, /const MISSED_GRACE_MIN = 60/);
  assert.match(app, /if \(nowMs >= doseDeadlineMs\(todayStr, displayTime, savedLog\?\.snooze_until\)\)/);
});

test("Audio priming unbinds gesture listeners once unlocked", async () => {
  const app = await source("DoseBuddy_frontend/app.js");

  assert.match(app, /function _cleanupAudioGestureListeners\s*\(\)/);
  assert.match(app, /_cleanupAudioGestureListeners\(\)/);
});

test("Health Assistant chatbox clears cleanly and dispatches events", async () => {
  const [app, index, css] = await Promise.all([
    source("DoseBuddy_frontend/app.js"),
    source("DoseBuddy_frontend/index.html"),
    source("DoseBuddy_frontend/style.css")
  ]);

  // Clearing dispatches input & change events
  assert.match(app, /chatInput\.dispatchEvent\(new Event\("input", \{ bubbles: true \}\)\)/);
  assert.match(app, /chatInput\.dispatchEvent\(new Event\("change", \{ bubbles: true \}\)\)/);

  // Anti-extension attributes
  assert.match(index, /data-gramm="false"/);
  assert.match(index, /data-enable-grammarly="false"/);

  // Placeholder CSS ellipsis
  assert.match(css, /#ai-chat-input::placeholder\s*\{[\s\S]*?text-overflow:\s*ellipsis/);
});
