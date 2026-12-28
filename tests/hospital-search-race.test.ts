import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const app = readFileSync(new URL("../DoseBuddy_frontend/app.js", import.meta.url), "utf8");

test("duplicate hospital searches share one request and stale searches cannot unlock the button", async () => {
  const source = app.slice(app.indexOf("let hospitalSearchRun ="), app.indexOf('document.addEventListener("DOMContentLoaded", () => {', app.indexOf("let hospitalSearchRun =")));
  const requests: Array<{ signal: AbortSignal; resolve: (value: unknown) => void }> = [];
  const button = { disabled: false, dataset: {} as Record<string, string> };
  const status = { textContent: "" };
  const root = { replaceChildren() {}, append() {} };
  const context: any = {
    API_BASE: "/api",
    AbortController,
    AbortSignal,
    document: { getElementById: (id: string) => id === "hospital-search-btn" ? button : id === "hospital-status" ? status : root },
    clearHospitalMap() {},
    ensureLeaflet: async () => null,
    renderHospitalResults: () => ({ count: 1, visibleCount: () => 1 }),
    hospitalResultsSummary: () => "One listing shown",
    authFetch: (_url: string, options: { signal: AbortSignal }) => new Promise((resolve, reject) => {
      requests.push({ signal: options.signal, resolve });
      options.signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
    })
  };
  runInNewContext(`${source} globalThis.search = sendCaregiverHospitalSearch;`, context);
  const first = context.search({ query: "Chittoor" });
  await context.search({ query: "Chittoor" });
  assert.equal(requests.length, 1);
  const second = context.search({ query: "Tirupati" });
  assert.equal(requests.length, 2);
  assert.equal(requests[0].signal.aborted, true);
  await first;
  assert.equal(button.disabled, true);
  requests[1].resolve({ ok: true, json: async () => ({ hospitals: [{}] }) });
  await second;
  assert.equal(button.disabled, false);
  assert.equal(status.textContent, "One listing shown");
});

test("selecting or submitting a location cancels outstanding suggestions", () => {
  assert.match(app, /const submitHospitalSearch = \(\) => \{\s*cancelHospitalSuggestions\(\)/);
  assert.match(app, /suggestionRequest\+\+;\s*suggestionAbort\?\.abort\(\);\s*suggestionAbort = null;/);
});
