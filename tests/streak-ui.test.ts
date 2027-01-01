import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import english from "../DoseBuddy_frontend/locales/en.json" with { type: "json" };

const translate = (key: string, params: Record<string, unknown> = {}) => {
  const value = key.split('.').reduce((part: any, name) => part?.[name], english as any);
  assert.equal(typeof value, 'string', `known translation key ${key}`);
  return value.replace(/\{(\w+)\}/g, (_: string, name: string) => String(params[name] ?? ''));
};

const app = await readFile(new URL("../DoseBuddy_frontend/app.js", import.meta.url), "utf8");
const code = app.slice(app.indexOf("function applyStreakToUI("), app.indexOf("async function renderReportsStreak()"));

test("dashboard reports fetch applies the same server streak to the visible panel", () => {
  const reports = app.slice(app.indexOf("async function renderReportsStreak()"), app.indexOf("function generateAiInsight("));
  assert.match(reports, /applyStreakToUI\(data, false\)/);
  assert.doesNotMatch(reports, /perfectDaysThisWeek\s*=\s*currentStreak/);
});

test("dashboard refreshes its streak independently and shares the cached reports request", async () => {
  const dashboard = app.slice(app.indexOf("async function renderDashboard()"), app.indexOf("async function renderHistory()"));
  assert.match(dashboard, /renderStreakPanel\(\)\.catch/);

  const panel = app.slice(app.indexOf("async function renderStreakPanel()"), app.indexOf('document.addEventListener("DOMContentLoaded", () => {', app.indexOf("async function renderStreakPanel()")));
  const calls: unknown[][] = [];
  let applied: any = null;
  const context = vm.createContext({
    currentUser: { id: 17 }, API_BASE: "/api",
    fetchJsonCached: async (...args: unknown[]) => { calls.push(args); return { currentStreak: 4, weekDays: [] }; },
    applyStreakToUI: (data: any, animate: boolean) => { applied = { data, animate }; },
    announceStreakBadge: () => {},
    document: { getElementById: () => ({ hidden: false, textContent: "" }) }, translate,
    console
  });
  await vm.runInContext(`${panel}; renderStreakPanel()`, context);
  assert.deepEqual(calls, [["/api/streaks/17", 10000]]);
  assert.equal(applied.data.currentStreak, 4);
  assert.equal(applied.animate, false);
});

test("streak request failure shows a retry instead of silently leaving zeroes", async () => {
  const panel = app.slice(app.indexOf("async function renderStreakPanel()"), app.indexOf('document.addEventListener("DOMContentLoaded", () => {', app.indexOf("async function renderStreakPanel()")));
  const status = { hidden: true, textContent: "" };
  const retry = { hidden: true };
  const context = vm.createContext({
    currentUser: { id: 17 }, API_BASE: "/api",
    document: { getElementById: (id: string) => id === "streak-retry" ? retry : status },
    fetchJsonCached: async () => { throw new Error("offline"); }, translate,
    console: { warn() {} }
  });
  await vm.runInContext(`${panel}; renderStreakPanel()`, context);
  assert.equal(status.hidden, false);
  assert.match(status.textContent, /unavailable/);
  assert.equal(retry.hidden, false);
});

test("dose and schedule changes invalidate cached streak evidence", () => {
  const taken = app.slice(app.indexOf("async function markDoseTaken("), app.indexOf("async function markDoseSkipped("));
  const skipped = app.slice(app.indexOf("async function markDoseSkipped("), app.indexOf("async function snoozeDose("));
  const zoneSync = app.slice(app.indexOf("async function syncBrowserTimeZone("), app.indexOf("async function fetchFullProfile("));
  assert.match(taken, /invalidateDataCache\([^\n]*"\/streaks\/"/);
  assert.match(skipped, /invalidateDataCache\([^\n]*"\/streaks\/"/);
  assert.match(zoneSync, /invalidateDataCache\([^\n]*"\/streaks\/"/);
  assert.match(app, /invalidateDataCache\("\/medications\/", "\/logs\/", "\/streaks\/", "\/refill-reminders"\)/);
});

test("streak UI uses server weekday states and clamps milestone progress", () => {
  const dots = Array.from({ length: 7 }, () => {
    const classes = new Set<string>();
    return { classList: { add: (name: string) => classes.add(name), remove: (...names: string[]) => names.forEach(name => classes.delete(name)), contains: (name: string) => classes.has(name) }, title: "" };
  });
  const ids: Record<string, any> = {};
  for (const id of ["streak-current", "streak-longest", "streak-sub-text", "streak-fire-icon", "streak-week-count", "badges-unlocked-count",
    "ms-3day-bar", "ms-7day-bar", "ms-30day-bar", "ms-week-bar", "ms-3day-pct", "ms-7day-pct", "ms-30day-pct", "ms-week-pct", "badges-grid"])
    ids[id] = { textContent: "", style: {}, innerHTML: "" };
  ids["streak-dots-row"] = { querySelectorAll: () => dots };
  const unit = { textContent: "days" };
  const context = vm.createContext({ document: { getElementById: (id: string) => ids[id], querySelector: () => unit }, escapeHtml: String, translate });
  vm.runInContext(code, context);
  const weekDays = ["perfect", "failed", "incomplete", "future", "future", "future", "future"].map((state, i) => ({
    date: `2026-12-${String(i + 14).padStart(2, "0")}`, state
  }));
  (context as any).data = { currentStreak: 1, longestStreak: 3, perfectDaysThisWeek: 1, today: "2026-12-16", weekDays,
    todayProgress: { total: 2, taken: 1, pending: 1, missed: 0, skipped: 0, unknown: 0 },
    allBadges: [{ key: "first_day", title: "First day", description: "One perfect day", icon: "star", unlocked: true }],
    unlockedBadges: [{ key: "first_day" }] };
  vm.runInContext("applyStreakToUI(data, false)", context);
  assert.equal(unit.textContent, "day");
  assert.equal(ids["streak-week-count"].textContent, "1/7 perfect days");
  assert.equal(dots[0].classList.contains("dot-perfect"), true);
  assert.equal(dots[1].classList.contains("dot-missed"), true);
  assert.equal(dots[2].classList.contains("dot-today"), true);
  assert.equal(dots[3].classList.contains("dot-missed"), false);
  assert.equal(ids["ms-3day-pct"].textContent, "33%");
  assert.equal(ids["badges-unlocked-count"].textContent, "1 badge earned");
  assert.match(ids["streak-sub-text"].textContent, /1 of 2 doses taken today/);
  assert.match(ids["badges-grid"].innerHTML, /<svg/);
  assert.doesNotMatch(ids["badges-grid"].innerHTML, /⭐|🔥|🏆|🏅/);
  vm.runInContext("setMilestoneBar('ms-3day-bar','ms-3day-pct',10,3)", context);
  assert.equal(ids["ms-3day-pct"].textContent, "100%");
});
