import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

test("prescription duration includes the start date and crosses calendar boundaries", async () => {
  const source = await readFile(new URL("../DoseBuddy_frontend/app.js", import.meta.url), "utf8");
  const start = source.indexOf("function medicationEndDate(");
  const end = source.indexOf("function medicationCalendarDate(", start);
  const calculate = new Function(`${source.slice(start, end)}; return medicationEndDate;`)();
  for (const [date, days, expected] of [
    ["2026-12-05", 5, "2026-12-09"],
    ["2026-12-30", 5, "2027-01-03"],
    ["2028-02-27", 5, "2028-03-02"],
    ["2027-02-27", 5, "2027-03-03"],
    ["2026-03-08", 1, "2026-03-08"]
  ]) assert.equal(calculate(date, days), expected);
  assert.throws(() => calculate("2026-02-30", 5));
  assert.throws(() => calculate("2026-12-05", 0));
});

async function schedulerHelpers() {
  const source = await readFile(new URL("../DoseBuddy_frontend/app.js", import.meta.url), "utf8");
  const start = source.indexOf("function medicationCalendarDate(");
  const end = source.indexOf("async function renderDashboard", start);
  assert.ok(start >= 0 && end > start, "scheduler calendar helpers must remain loadable");
  return new Function(`${source.slice(start, end)}; return { medicationCalendarDate, isMedicationActiveToday };`)();
}

test("scheduler treats a UTC-midnight API date as the same local medication date", async () => {
  const { isMedicationActiveToday, medicationCalendarDate } = await schedulerHelpers();
  assert.equal(medicationCalendarDate("2026-10-16T00:00:00.000Z"), "2026-10-16");
  assert.equal(isMedicationActiveToday({ name: "future reminder", startDate: "2026-10-16T00:00:00.000Z", endDate: "2026-10-16T00:00:00.000Z" }, "2026-10-16"), true);
});

test("scheduler still excludes a medication that starts on a later calendar date", async () => {
  const { isMedicationActiveToday } = await schedulerHelpers();
  assert.equal(isMedicationActiveToday({ name: "not started", startDate: "2026-10-17T00:00:00.000Z", endDate: "2026-10-18T00:00:00.000Z" }, "2026-10-16"), false);
});


test("foreground eligibility uses saved timezone, schedule activation and version", async () => {
  const source = await readFile(new URL("../DoseBuddy_frontend/app.js", import.meta.url), "utf8");
  const helpers = source.slice(source.indexOf("function reminderLocalParts("), source.indexOf("function triggerDoseNotification("));
  const med = {id: 1, scheduleVersion: 2, scheduleEffectiveAt: "2026-12-05T11:30:00Z"};
  const h = new Function("currentUser", "medsCache", `${helpers}; return {reminderInstant, reminderEligible, reminderLocalParts};`)({timeZone: "Asia/Kolkata"}, [med]);
  assert.equal(h.reminderEligible(med, "2026-12-05", "09:00"), false);
  assert.equal(h.reminderEligible(med, "2026-12-05", "18:00"), true);
  assert.equal(h.reminderEligible({...med, scheduleVersion: 1}, "2026-12-05", "18:00"), false);
  assert.equal(new Date(h.reminderInstant("2026-12-05", "18:00")).toISOString(), "2026-12-05T12:30:00.000Z");
  assert.equal(new Date(h.reminderInstant("2026-03-08", "02:30", "America/New_York")).toISOString(), "2026-03-08T07:00:00.000Z");
  assert.equal(new Date(h.reminderInstant("2026-11-01", "01:30", "America/New_York")).toISOString(), "2026-11-01T05:30:00.000Z");
});

test("reopening after a dose became due does not replay its notification or sound", async () => {
  const { runInNewContext } = await import("node:vm");
  const source = await readFile(new URL("../DoseBuddy_frontend/app.js", import.meta.url), "utf8");
  const code = source.slice(source.indexOf("function triggerDoseNotification("), source.indexOf("function clearScheduledTimeouts("));
  let alerts = 0;
  const due = Date.now() - 60_000;
  const context: any = {
    currentUser: { id: 1 }, document: { visibilityState: "visible" },
    _visibleSince: Date.now(), logs: [], NOTIF_PREFS_KEY: "prefs",
    reminderEligible: () => true, loadFromLS: () => ({ "medicine-reminders": true }),
    reminderInstant: () => due, addNotification: () => { alerts++; },
    playReminderSound: () => { alerts++; }
  };
  runInNewContext(`${code} globalThis.trigger = triggerDoseNotification;`, context);
  context.trigger({ id: 2, name: "Test" }, "2026-12-14", "09:00");
  assert.equal(alerts, 0);
});

test("signing in again in the same tab does not replay an overdue reminder", async () => {
  const { runInNewContext } = await import("node:vm");
  const source = await readFile(new URL("../DoseBuddy_frontend/app.js", import.meta.url), "utf8");
  const login = source.slice(source.indexOf("function completeLoginFromResponse("), source.indexOf("async function activateDashboardAfterTimeZoneSync("));
  const reminder = source.slice(source.indexOf("function triggerDoseNotification("), source.indexOf("function clearScheduledTimeouts("));
  const due = Date.now() - 60_000;
  let alerts = 0;
  const context: any = {
    currentUser: null, _visibleSince: due - 60_000, _reminderIntervalId: null,
    document: { visibilityState: "visible" }, logs: [], NOTIF_PREFS_KEY: "prefs", API_BASE: "/api",
    LS_CURRENT_USER_KEY: "user", console, Date, setInterval: () => 1, checkReminders() {},
    storeTokens() {}, saveToLS() {}, clearCachedUserData() {}, loadNotifStore() {}, refreshNotifBadge() {}, setLanguage: async () => {}, initialLanguage: () => 'en',
    resetAiConversationForSession() {}, loadAiConversationLocally() {},
    syncMissedNotificationHistory: async () => true, showAppViews() {}, ensurePushSubscription() {},
    activateDashboardAfterTimeZoneSync: async () => {}, showToast() {}, scheduleNotificationPermissionPrompt() {},
    reminderEligible: () => true, loadFromLS: () => ({ "medicine-reminders": true }),
    reminderInstant: () => due, addNotification: () => { alerts++; },
  };
  runInNewContext(`${login}\n${reminder}\nglobalThis.login=completeLoginFromResponse;globalThis.trigger=triggerDoseNotification;globalThis.visibleSince=()=>_visibleSince;`, context);
  context.login({ id: 1, accessToken: "test", refreshToken: "test" });
  assert.ok(context.visibleSince() > due);
  context.trigger({ id: 2, name: "Test" }, "2026-12-14", "09:00");
  assert.equal(alerts, 0);
});


test("hidden tabs leave reminder reconciliation to background push", async () => {
  const { runInNewContext } = await import("node:vm");
  const source = await readFile(new URL("../DoseBuddy_frontend/app.js", import.meta.url), "utf8");
  const start = source.indexOf("function checkReminders(");
  const end = source.indexOf("// ── TERTIARY:", start);
  assert.ok(start >= 0 && end > start);
  runInNewContext(`${source.slice(start, end)}\ncheckReminders();`,
    { document: { visibilityState: "hidden" } });
});

test("background tabs stop their periodic reminder timer and restart it on return", async () => {
  const { runInNewContext } = await import("node:vm");
  const source = await readFile(new URL("../DoseBuddy_frontend/app.js", import.meta.url), "utf8");
  const start = source.indexOf("let _reminderIntervalId = null;");
  const end = source.indexOf("// ── Service Worker registration", start);
  assert.ok(start >= 0 && end > start);
  let onVisibility!: () => void;
  let starts = 0;
  let stops = 0;
  const document = { visibilityState: "visible", addEventListener: (_name: string, handler: () => void) => { onVisibility = handler; } };
  const context: any = { document, currentUser: { id: 1 }, checkReminders() {},
    setInterval: () => ++starts, clearInterval: () => { stops++; } };
  runInNewContext(`${source.slice(start, end)}\nglobalThis.interval=()=>_reminderIntervalId;`, context);
  document.visibilityState = "hidden";
  onVisibility();
  assert.equal(stops, 0);
  document.visibilityState = "visible";
  onVisibility();
  assert.equal(starts, 1);
  assert.equal(context.interval(), 1);
  document.visibilityState = "hidden";
  onVisibility();
  assert.equal(stops, 1);
  assert.equal(context.interval(), null);
});

test("actual foreground scheduler skips a newly added past slot and arms only the future slot", async () => {
  const { runInNewContext } = await import("node:vm");
  const source = await readFile(new URL("../DoseBuddy_frontend/app.js", import.meta.url), "utf8");
  const helpers = source.slice(source.indexOf("function reminderLocalParts("), source.indexOf("function triggerDoseNotification("));
  const scheduler = source.slice(source.indexOf("function scheduleMedicineReminders("), source.indexOf("function _handleMissedDoseCheck("));
  const deadline = source.slice(source.indexOf("function doseDeadlineMs("), source.indexOf("function doseStatusAtDeadline("));
  const timers: Array<{callback: Function; delay: number}> = [];
  let alerts = 0;
  let menuRefreshes = 0;
  const fixed = Date.parse("2026-12-05T11:30:00Z");
  class Clock extends Date { constructor(value?: any) { super(value === undefined ? fixed : value); } static now() { return fixed; } }
  const context: any = {
    Date: Clock, Intl, document: { visibilityState: "visible" }, currentUser: {id: 1, timeZone: "Asia/Kolkata"},
    medsCache: [{id: 2, name: "test", scheduleVersion: 1, scheduleEffectiveAt: "2026-12-05T11:30:00Z", times: ["09:00", "18:00"]}],
    logs: [],
    _lastScheduledDate: "", _doseTimers: {}, MISSED_GRACE_MIN: 60,
    firedReminderKeys: new Set(), firedMissedAlertKeys: new Set(),
    _clearDoseTimers() {}, isMedicationActiveToday: () => true, getDoseStatus: () => "PENDING",
    triggerDoseNotification: () => { alerts++; }, _handleMissedDoseCheck: () => { alerts++; },
    invalidateDataCache: () => {}, renderDashboard: async () => { menuRefreshes++; },
    setTimeout: (callback: Function, delay: number) => { timers.push({callback, delay}); return timers.length; },
    console: {log() {}, warn() {}, error(message: string) { throw new Error(message); }}
  };
  runInNewContext(`${helpers}
${deadline}
${scheduler}
scheduleMedicineReminders();`, context);
  assert.equal(alerts, 0, "no immediate reminder or missed alert for 9 AM");
  assert.deepEqual(timers.map(t => t.delay), [1800000, 3600000, 7200000], "the 30-minute menu refresh precedes the 6 PM reminder and deadline");
  timers[0].callback();
  assert.equal(alerts, 0, "opening the Snooze menu must not send an early reminder");
  assert.equal(menuRefreshes, 1);
  timers[1].callback();
  assert.equal(alerts, 1);
});

test("foreground scheduler arms a saved Snooze wake before the original deadline", async () => {
  const { runInNewContext } = await import("node:vm");
  const source = await readFile(new URL("../DoseBuddy_frontend/app.js", import.meta.url), "utf8");
  const helpers = source.slice(source.indexOf("function reminderLocalParts("), source.indexOf("function triggerDoseNotification("));
  const scheduler = source.slice(source.indexOf("function scheduleMedicineReminders("), source.indexOf("function _handleMissedDoseCheck("));
  const deadline = source.slice(source.indexOf("function doseDeadlineMs("), source.indexOf("function doseStatusAtDeadline("));
  const fixed = Date.parse("2026-12-05T08:05:00Z");
  class Clock extends Date { constructor(value?: any) { super(value === undefined ? fixed : value); } static now() { return fixed; } }
  const timers: number[] = [];
  const context: any = {
    Date: Clock, Intl, document: { visibilityState: "visible" }, currentUser: { id: 1, timeZone: "UTC" },
    medsCache: [{ id: 2, name: "test", scheduleVersion: 1, times: ["08:00"] }],
    logs: [{ medId: 2, date: "2026-12-05", time: "08:00", snooze_until: "2026-12-05T08:20:00.000Z" }],
    _lastScheduledDate: "", _doseTimers: {}, MISSED_GRACE_MIN: 60,
    firedReminderKeys: new Set(), firedMissedAlertKeys: new Set(),
    _clearDoseTimers() {}, isMedicationActiveToday: () => true, getDoseStatus: () => "PENDING",
    triggerDoseNotification() {}, _handleMissedDoseCheck() {}, renderDashboard: async () => {},
    setTimeout: (_callback: Function, delay: number) => { timers.push(delay); return timers.length; },
    console: { log() {}, warn() {}, error(message: string) { throw new Error(message); } }
  };
  runInNewContext(`${helpers}\n${deadline}\n${scheduler}\nscheduleMedicineReminders();`, context);
  assert.deepEqual(timers, [15 * 60_000, 75 * 60_000]);
});

test("dashboard removes late taking and treats each scheduled slot independently", async () => {
  const source = await readFile(new URL("../DoseBuddy_frontend/app.js", import.meta.url), "utf8");
  const helper = source.slice(source.indexOf("const MISSED_GRACE_MIN = 60"), source.indexOf("// Per-dose timer registry"));
  const statusAt = new Function("reminderInstant", "reminderZone", `${helper}; return doseStatusAtDeadline;`)((date: string, time: string) => Date.parse(`${date}T${time}:00Z`), () => "UTC");
  const atTen = Date.parse("2026-06-01T10:00:00Z");
  assert.equal(statusAt("PENDING", "2026-06-01", "09:00", atTen - 1000), "PENDING");
  assert.equal(statusAt("PENDING", "2026-06-01", "09:00", atTen), "MISSED");
  assert.equal(statusAt("PENDING", "2026-06-01", "21:00", atTen), "PENDING");
  assert.equal(statusAt("TAKEN", "2026-06-01", "09:00", atTen), "TAKEN");
  assert.equal(statusAt("SKIPPED", "2026-06-01", "09:00", atTen), "SKIPPED");
  assert.equal(statusAt("PENDING", "2026-06-02", "09:00", atTen), "PENDING");
  assert.doesNotMatch(source, /Mark taken late/);
});

test("a 9 PM dose is missed after 10 PM in the saved local zone", async () => {
  const source = await readFile(new URL("../DoseBuddy_frontend/app.js", import.meta.url), "utf8");
  const reminderHelpers = source.slice(source.indexOf("function reminderLocalParts("), source.indexOf("function triggerDoseNotification("));
  const statusHelper = source.slice(source.indexOf("const MISSED_GRACE_MIN = 60"), source.indexOf("// Per-dose timer registry"));
  const h = new Function("currentUser", `${reminderHelpers}\n${statusHelper}; return {reminderInstant,doseStatusAtDeadline};`)({timeZone: "Asia/Kolkata"});
  const now = Date.parse("2026-12-22T17:10:00Z"); // 22:40 in Kolkata
  assert.equal(new Date(h.reminderInstant("2026-12-22", "21:00")).toISOString(), "2026-12-22T15:30:00.000Z");
  assert.equal(h.doseStatusAtDeadline("PENDING", "2026-12-22", "21:00", now), "MISSED");
  assert.equal(new Date(h.reminderInstant("2026-12-22", "21:00", "UTC")).toISOString(), "2026-12-22T21:00:00.000Z");
});
