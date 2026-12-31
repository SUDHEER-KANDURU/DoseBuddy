import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const app = readFileSync(new URL("../DoseBuddy_frontend/app.js", import.meta.url), "utf8");
const html = readFileSync(new URL("../DoseBuddy_frontend/index.html", import.meta.url), "utf8");

test("dashboard medicine card counts medicines while pending counts scheduled slots", () => {
  assert.match(html, /<p class="stat-label" data-i18n="dashboard\.totalMedicines">Total Medicines<\/p>\s*<h2 class="stat-value" id="totalDoses">/);
  assert.match(app, /if \(totalElem\)\s+totalElem\.textContent\s+= meds\.length;/);
  assert.match(app, /const pending = Math\.max\(0, totalDoses - takenDoses - missedDoses - skippedDoses\)/);
});

test("health score excludes missing BMI and vitals instead of awarding default points", () => {
  const source = app.slice(app.indexOf("function adashRenderHealthScore("), app.indexOf("function animateCounter("));
  const elements = new Map<string, any>();
  const get = (id: string) => {
    if (!elements.has(id)) elements.set(id, { style: {}, textContent: "", className: "" });
    return elements.get(id);
  };
  const context: any = {
    document: { getElementById: get },
    setTimeout: (callback: () => void) => callback(),
    animateCounter: (element: any, _from: number, to: number) => { element.textContent = String(to); }
  };
  runInNewContext(`${source} globalThis.score = adashRenderHealthScore;`, context);
  context.score({ totalDoses: 2, adherencePercentage: 100 }, [], []);
  assert.equal(get("adash-overall-score").textContent, "100");
  assert.equal(get("adash-val-bmi").textContent, "Not tracked");
  assert.equal(get("adash-val-vitals").textContent, "Not tracked");
  assert.equal(get("adash-score-coverage").textContent, "1 of 3 areas tracked; missing data excluded");
  context.score({ totalDoses: 0, adherencePercentage: 0 }, [], []);
  assert.equal(get("adash-overall-score").textContent, "—");
  assert.equal(get("adash-score-badge").textContent, "Not enough data");
});

test("deleting a vital invalidates all cached vital views before refresh", async () => {
  const source = app.slice(app.indexOf("async function deleteVitalRecord("), app.indexOf("function renderVitalsCharts("));
  const actions: string[] = [];
  const context: any = {
    API_BASE: "/api",
    authFetch: async () => ({ ok: true, status: 204 }),
    invalidateDataCache: (fragment: string) => { actions.push(`invalidate:${fragment}`); },
    showToast: () => {},
    renderVitalsView: async () => { actions.push("refresh"); }
  };
  runInNewContext(`${source} globalThis.removeVital = deleteVitalRecord;`, context);
  await context.removeVital(7);
  assert.deepEqual(actions, ["invalidate:/vitals/", "refresh"]);
});

test("an older vitals response cannot restore a deleted reading", async () => {
  const source = app.slice(app.indexOf("async function loadVitalsHistory("), app.indexOf("async function loadVitalsTrend("));
  let resolveOld!: (value: any) => void;
  const oldRead = new Promise(resolve => { resolveOld = resolve; });
  let reads = 0;
  const shown: string[] = [];
  const context: any = {
    currentUser: { id: 1 }, API_BASE: "/api", console,
    fetchJsonCached: () => ++reads === 1 ? oldRead : Promise.resolve([]),
    renderVitalsTable: (rows: any[]) => shown.push(`rows:${rows.length}`),
    renderVitalsInsights: (rows: any[]) => shown.push(`insights:${rows.length}`)
  };
  runInNewContext(`let vitalsRenderId = 1; ${source} globalThis.load = loadVitalsHistory;`, context);
  const stale = context.load(1);
  runInNewContext("vitalsRenderId = 2", context);
  await context.load(2);
  resolveOld([{ id: 7 }]);
  await stale;
  assert.deepEqual(shown, ["rows:0", "insights:0"]);
});

test("empty-vitals validation clears once a measurement is entered", () => {
  const source = app.slice(app.indexOf("function setupVitals()"), app.indexOf("async function renderVitalsView()"));
  const listeners = new Map<string, Function>();
  const error = { textContent: "Please enter at least one vital measurement." };
  const form = { addEventListener: (name: string, callback: Function) => listeners.set(name, callback) };
  const fields = new Map<string, any>([["vf-general-err", error], ["vf-bp-sys", { value: "" }], ["vitals-form", form]]);
  const context: any = {
    document: { querySelectorAll: () => [], getElementById: (id: string) => fields.get(id) },
    submitVitals: async () => {}
  };
  runInNewContext(`${source} setupVitals();`, context);
  listeners.get("input")!();
  assert.match(error.textContent, /Please enter/);
  fields.get("vf-bp-sys").value = "120";
  listeners.get("input")!();
  assert.equal(error.textContent, "");
});

test("prescription review retains a stated month course and specific meal instruction", () => {
  assert.match(app, /item\.duration \? escapeHtml\(item\.duration\) : "Duration not stated"/);
  const normalizer = app.slice(app.indexOf("    function getNormalizedFoodInstruction("), app.indexOf("    function renderModalCard("));
  const context: any = {};
  runInNewContext(`${normalizer} globalThis.normalizeFood = getNormalizedFoodInstruction;`, context);
  assert.equal(context.normalizeFood("Before Breakfast"), "Before Breakfast");
  assert.equal(context.normalizeFood("After Dinner"), "After Dinner");
  assert.match(app, /item\.duration = newDuration \? `\$\{newDuration\} Days` : \(item\.duration \|\| ""\)/);
  const cards = app.slice(app.indexOf("    function getNormalizedFoodInstruction("), app.indexOf("    function openPrescriptionModal("));
  const cardContext: any = { escapeHtml: (value: unknown) => String(value) };
  runInNewContext(`${cards} globalThis.card = renderModalCard;`, cardContext);
  const item = { id: "sample", name: "Synthetic", dosage: "1 tablet", foodInstruction: "Before Breakfast",
    duration: "2 months", startDate: "2026-12-01", endDate: "", sourceText: "Before Breakfast for 2 months", sourcePage: 1,
    morning: true, _isEditing: false };
  assert.match(cardContext.card(item, 0), /Before Breakfast/);
  assert.match(cardContext.card(item, 0), /Source wording · page 1/);
  item._isEditing = true;
  assert.match(cardContext.card(item, 0), /value="Before Breakfast" selected/);
});

test("vital chart tooltips distinguish readings recorded on the same day", () => {
  const source = app.slice(app.indexOf("function renderVitalsCharts("), app.indexOf("function destroyVitalsCharts("));
  const charts: any[] = [];
  const context: any = {
    document: {
      body: { classList: { contains: () => false } },
      getElementById: () => ({ style: {} })
    },
    Chart: class { constructor(_canvas: unknown, config: any) { charts.push(config); } }
  };
  runInNewContext(`let vitalsBpChart = null, vitalsSugarChart = null, vitalsWeightChart = null; ${source} globalThis.render = renderVitalsCharts;`, context);
  context.render([
    { recordedAt: "2026-12-28T08:00:00", bloodSugar: 95 },
    { recordedAt: "2026-12-28T20:00:00", bloodSugar: 110 }
  ]);
  const title = charts[1].options.plugins.tooltip.callbacks.title;
  assert.notEqual(title([{ dataIndex: 0 }]), title([{ dataIndex: 1 }]));
});

test("OCR save contrast and hydration controls have explicit UI states", () => {
  const css = readFileSync(new URL("../DoseBuddy_frontend/style.css", import.meta.url), "utf8");
  const waterCss = readFileSync(new URL("../DoseBuddy_frontend/water-tracker.css", import.meta.url), "utf8");
  assert.match(css, /body\.dark-mode \.prx-btn-primary\s*\{[^}]*background: #32d5cc;[^}]*color: #071d1b;/);
  assert.match(waterCss, /\.water-header-actions \{ width: 100%; justify-content: space-between/);
  assert.match(html, /Status labels use fixed number ranges\. Meal or fasting context is not recorded/);
});

test("profile edits are protected from background refresh and accidental close", () => {
  assert.match(app, /modal-profile" && profileFormIsDirty\(\) && !confirm\("Discard unsaved profile changes\?"\)/);
  assert.match(app, /classList\.contains\("modal-open"\) && !profileFormIsDirty\(\)/);
  assert.match(html, /id="ps-email"[^>]*readonly/);
});
