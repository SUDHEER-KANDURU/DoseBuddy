import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const app = readFileSync(new URL("../DoseBuddy_frontend/app.js", import.meta.url), "utf8");
const responsive = readFileSync(new URL("../DoseBuddy_frontend/responsive.css", import.meta.url), "utf8");
const mobileHistoryLabels = Object.fromEntries([...responsive.matchAll(/\.history-table tbody td:nth-child\((\d)\)::before \{ content: "([^"]+)"; \}/g)].map(([, index, label]) => [Number(index), label]));
const historySource = app.slice(app.indexOf("function formatDisplayDate("), app.indexOf("function getDoseStatus(") );
assert.ok(historySource.startsWith("function formatDisplayDate("));

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function fakeElement() {
  const classes = new Set<string>();
  return {
    style: {} as Record<string, string>, textContent: "", className: "", children: [] as any[],
    classList: { add: (name: string) => classes.add(name), contains: (name: string) => classes.has(name) },
    appendChild(child: any) { this.children.push(child); },
    replaceChildren() { this.children = []; this.html = ""; },
    html: "",
    set innerHTML(value: string) { this.html = value; this.children = []; },
    get innerHTML() { return this.html; },
  };
}

function historyHarness() {
  const tbody = fakeElement();
  const title = fakeElement();
  const subtitle = fakeElement();
  const empty = { ...fakeElement(), querySelector: (selector: string) => selector === ".history-empty-title" ? title : subtitle };
  const fields = new Map<string, any>([["history-body", tbody], ["history-empty", empty]]);
  fields.set("history-filter-error", { ...fakeElement(), hidden: true });
  fields.set("history-load-more", { ...fakeElement(), hidden: true, disabled: false, onclick: null });
  for (const id of ["history-from", "history-to", "history-medicine", "history-status"]) fields.set(id, { value: "" });
  for (const id of ["hist-taken-count", "hist-missed-count", "hist-skipped-count", "hist-pending-count", "hist-adherence-pct"]) fields.set(id, fakeElement());
  const history = deferred<any>();
  const stats = deferred<any>();
  const context: any = {
    document: { getElementById: (id: string) => fields.get(id), createElement: fakeElement },
    API_BASE: "/api", currentUser: { id: 1 }, URLSearchParams,
    resolveDashboardPatient: async () => ({ id: 1, viewAdherenceHistory: true }),
    authFetch: () => history.promise, fetchJsonCached: () => stats.promise, fetchJsonFresh: () => stats.promise,
    console: { error() {}, warn() {} },
  };
  runInNewContext(`let _historyRenderId = 0; ${historySource} globalThis.renderHistory = renderHistory;`, context);
  return { context, tbody, empty, title, subtitle, fields, history, stats };
}

test("history replaces skeletons with real rows without waiting for stats", async () => {
  const h = historyHarness();
  const rendering = h.context.renderHistory();
  assert.match(h.tbody.innerHTML, /schedule-skeleton/);
  h.history.resolve({ ok: true, json: async () => [{ date: "2026-12-11", time: "09:00", medicineName: "Test", dosage: "1", status: "TAKEN" }] });
  await rendering;
  assert.equal(h.tbody.innerHTML, "");
  assert.equal(h.tbody.children.length, 1);
  assert.equal(h.tbody.children[0].children[0].textContent, "11/12/2026");
  assert.equal(h.tbody.children[0].children[4].children[0].textContent, "TAKEN");
  assert.equal(h.empty.style.display, "none");
  h.stats.resolve({ takenDoses: 1, skipped: 2, adherencePercentage: 33.3 });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.fields.get("hist-taken-count").textContent, 1);
  assert.equal(h.fields.get("hist-skipped-count").textContent, 2);
});

test("history date filters validate DD/MM/YYYY and send ISO dates to the API", async () => {
  const h = historyHarness();
  const urls: string[] = [];
  h.context.authFetch = async (url: string) => { urls.push(url); return { ok: true, json: async () => [] }; };
  h.context.fetchJsonCached = async () => ({});
  h.fields.get("history-from").value = "31/02/2026";
  await h.context.renderHistory();
  assert.match(h.fields.get("history-filter-error").textContent, /DD\/MM\/YYYY/);
  assert.equal(urls.length, 0);

  h.fields.get("history-from").value = "09/01/2026";
  h.fields.get("history-to").value = "12/01/2026";
  await h.context.renderHistory();
  assert.equal(h.fields.get("history-filter-error").hidden, true);
  assert.ok(urls.some(url => url.includes("from=2026-01-09") && url.includes("to=2026-01-12")));
});

test("history clears skeletons on empty response and failure, then restores empty copy", async () => {
  const h = historyHarness();
  const first = h.context.renderHistory();
  h.history.reject(new Error("offline"));
  await first;
  assert.equal(h.tbody.innerHTML, "");
  assert.equal(h.empty.style.display, "flex");
  assert.equal(h.title.textContent, "Could not load history");
  h.context.authFetch = async () => ({ ok: true, json: async () => [] });
  await h.context.renderHistory();
  assert.equal(h.tbody.innerHTML, "");
  assert.equal(h.title.textContent, "No matching actions");
  assert.match(h.subtitle.textContent, /mark a dose/);
  h.stats.reject(new Error("stats offline"));
});

test("caregiver history reads only the selected patient's shared records", async () => {
  const h = historyHarness();
  const urls: string[] = [];
  h.context.currentUser = { id: 1, role: "CAREGIVER" };
  h.context.resolveDashboardPatient = async () => ({ id: 42, viewAdherenceHistory: true });
  h.context.authFetch = async (url: string) => { urls.push(url); return { ok: true, json: async () => [] }; };
  h.context.fetchJsonCached = async (url: string) => { urls.push(url); return {}; };
  h.context.fetchJsonFresh = async (url: string) => { urls.push(url); return {}; };
  await h.context.renderHistory();
  assert.ok(urls.some(url => url.includes("/logs/history/42?")));
  assert.ok(urls.some(url => url.includes("/logs/adherence/stats/42?")));
  assert.ok(urls.every(url => !url.includes("/logs/history/1?") && !url.includes("/logs/adherence/stats/1?")));
});

test("history loads older recorded actions without discarding the first page", async () => {
  const h = historyHarness();
  const urls: string[] = [];
  h.context.authFetch = async (url: string) => {
    urls.push(url);
    const count = url.includes("page=0") ? 100 : 1;
    return { ok: true, json: async () => Array.from({ length: count }, (_, id) =>
      ({ date: "2026-12-11", time: "09:00", medicineName: `Test ${id}`, dosage: "1", status: "TAKEN" })) };
  };
  await h.context.renderHistory();
  const button = h.fields.get("history-load-more");
  assert.equal(button.hidden, false);
  await button.onclick();
  assert.equal(h.tbody.children.length, 101);
  assert.equal(button.hidden, true);
  assert.ok(urls.some(url => url.includes("size=100") && url.includes("page=1")));
});

test("history applies the same filters when loading older pages", async () => {
  const h = historyHarness();
  const urls: string[] = [];
  h.fields.get("history-from").value = "01/12/2026";
  h.fields.get("history-medicine").value = "Sample";
  h.fields.get("history-status").value = "TAKEN";
  h.context.authFetch = async (url: string) => {
    urls.push(url);
    return { ok: true, json: async () => Array.from({ length: url.includes("page=0") ? 100 : 1 }, () =>
      ({ date: "2026-12-11", time: "09:00", medicineName: "Sample", dosage: "1", status: "TAKEN" })) };
  };
  await h.context.renderHistory();
  await h.fields.get("history-load-more").onclick();
  assert.equal(urls.length, 2);
  for (const url of urls) {
    assert.match(url, /from=2026-12-01/);
    assert.match(url, /medicine=Sample/);
    assert.match(url, /status=TAKEN/);
  }
});

test("status pills keep a single dot marker beside their text", () => {
  assert.doesNotMatch(responsive, /\.status-(?:taken|missed|pending)::before\s*\{\s*content:/);
});

test("mobile History labels follow the rendered table column order", () => {
  assert.deepEqual(mobileHistoryLabels, { 1: "Date", 2: "Time", 3: "Medicine", 4: "Dosage", 5: "Status" });
  assert.match(responsive, /\.history-table tbody td:nth-child\(4\) \{ display: flex; \}/);
});
