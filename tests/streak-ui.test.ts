import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";

const app = await readFile(new URL("../DoseBuddy_frontend/app.js", import.meta.url), "utf8");
const code = app.slice(app.indexOf("function applyStreakToUI("), app.indexOf("async function renderReportsStreak()"));

test("dashboard reports fetch applies the same server streak to the visible panel", () => {
  const reports = app.slice(app.indexOf("async function renderReportsStreak()"), app.indexOf("function generateAiInsight("));
  assert.match(reports, /applyStreakToUI\(data, false\)/);
  assert.doesNotMatch(reports, /perfectDaysThisWeek\s*=\s*currentStreak/);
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
  const context = vm.createContext({ document: { getElementById: (id: string) => ids[id], querySelector: () => unit } });
  vm.runInContext(code, context);
  const weekDays = ["perfect", "failed", "incomplete", "future", "future", "future", "future"].map((state, i) => ({
    date: `2026-12-${String(i + 14).padStart(2, "0")}`, state
  }));
  (context as any).data = { currentStreak: 1, longestStreak: 3, perfectDaysThisWeek: 1, today: "2026-12-16", weekDays,
    allBadges: [{ key: "first_day", title: "First day", description: "One perfect day", icon: "⭐", unlocked: true }],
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
  vm.runInContext("setMilestoneBar('ms-3day-bar','ms-3day-pct',10,3)", context);
  assert.equal(ids["ms-3day-pct"].textContent, "100%");
});
