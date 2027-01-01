import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const app = readFileSync(new URL("../DoseBuddy_frontend/app.js", import.meta.url), "utf8");
const html = readFileSync(new URL("../DoseBuddy_frontend/index.html", import.meta.url), "utf8");
const style = readFileSync(new URL("../DoseBuddy_frontend/style.css", import.meta.url), "utf8");
const responsive = readFileSync(new URL("../DoseBuddy_frontend/responsive.css", import.meta.url), "utf8");

test("patient medicine rows keep the name clean and put Info before Delete in Actions", () => {
  const name = app.indexOf("nameCell.appendChild(medicineName);");
  const info = app.indexOf('detailsBtn.className = "medicine-info-button"', name);
  const deleteAction = app.indexOf("if (deleteBtn) actionWrapper.appendChild(deleteBtn);", info);
  assert.ok(name > 0 && info > name && deleteAction > info);
  assert.doesNotMatch(app.slice(name - 100, info), /nameCell\.appendChild\(detailsBtn\)/);
  assert.match(app.slice(info, deleteAction), /actionWrapper\.appendChild\(detailsBtn\)/);
  assert.match(app.slice(info, deleteAction), /openStockModal\(Number\(med\.id\), med\)/);
  assert.match(style, /\.medicine-info-button\s*\{[^}]*width:\s*32px;[^}]*height:\s*32px/);
  assert.match(html, /id="medicine-edit-form" hidden/);
});

test("the existing details modal stays editable when optional stock details are unavailable", async () => {
  const elements: Record<string, any> = {};
  for (const id of ["stock-modal", "stock-modal-summary", "stock-modal-course", "stock-transaction-list",
    "stock-update-form", "stock-modal-title", "medicine-edit-form", "medicine-edit-name",
    "medicine-edit-dosage", "medicine-edit-instructions", "medicine-edit-start",
    "medicine-edit-end", "medicine-edit-error"]) {
    elements[id] = { hidden: true, value: "", textContent: "", replaceChildren() {}, focus() {} };
  }
  const urls: string[] = [];
  const start = app.indexOf("async function openStockModal(");
  const end = app.indexOf("/**", start);
  const open = runInNewContext(`let activeStockMedicineId=null,stockModalReturnFocus=null,stockModalRequestId=0;${app.slice(start, end)}\nopenStockModal`, {
    document: { activeElement: null, getElementById: (id: string) => elements[id] || null },
    API_BASE: "/api", authFetch: async (url: string) => {
      urls.push(url); return { ok: false, json: async () => ({ message: "Stock schema unavailable" }) };
    }, showToast: () => { throw new Error("Edit mode must remain open"); }
  }) as (id: number, medicine: any) => Promise<void>;
  await open(7, { id: 7, name: "Test medicine", dosage: "1 tablet", instructions: "With food",
    startDate: "2026-12-15", endDate: "2026-12-20" });
  assert.deepEqual(urls, ["/api/medications/7/stock"]);
  assert.equal(elements["stock-modal"].hidden, false);
  assert.equal(elements["medicine-edit-form"].hidden, false);
  assert.equal(elements["medicine-edit-name"].value, "Test medicine");
  assert.equal(elements["medicine-edit-start"].value, "2026-12-15");
  assert.match(elements["stock-modal-summary"].textContent, /still edit/);
});

test("medicine edits save through the existing update API and refresh the schedule", async () => {
  const listeners = new Map<string, Function>();
  const button = { disabled: false };
  const element = (id: string) => ({
    addEventListener: (event: string, handler: Function) => listeners.set(`${id}:${event}`, handler),
    querySelector: () => button, hidden: false, value: "", textContent: ""
  });
  const elements: Record<string, any> = Object.fromEntries([
    "refill-dock", "stock-modal", "stock-update-form", "stock-modal-close", "stock-update-type",
    "medicine-edit-form", "medicine-edit-error", "medicine-edit-name", "medicine-edit-dosage",
    "medicine-edit-instructions", "medicine-edit-start", "medicine-edit-end"
  ].map(id => [id, element(id)]));
  elements["medicine-edit-name"].value = "Updated medicine";
  elements["medicine-edit-dosage"].value = "2 tablets";
  elements["medicine-edit-instructions"].value = "With food";
  elements["medicine-edit-start"].value = "2026-12-15";
  elements["medicine-edit-end"].value = "2026-12-20";
  const calls: any[] = [], refreshes: string[] = [];
  const start = app.indexOf("function setupRefillDock()");
  const end = app.indexOf("async function loadRefillDock()", start);
  const setup = runInNewContext(`let activeStockMedicineId=7,pendingStockRequestKey=null,stockModalReturnFocus=null,stockModalRequestId=0,medsCache=[1],medsCacheDate="2026-12-15";${app.slice(start, end)}\nsetupRefillDock`, {
    document: { getElementById: (id: string) => elements[id] || null, addEventListener() {} },
    API_BASE: "/api", authFetch: async (url: string, options: any) => {
      calls.push([url, options]); return { ok: true };
    }, invalidateDataCache: (...paths: string[]) => refreshes.push(paths.join(",")),
    renderDashboard: async () => { refreshes.push("dashboard"); },
    loadRefillDock: async () => { refreshes.push("refills"); },
    showToast: (message: string) => refreshes.push(message), console
  }) as () => void;
  setup();
  await listeners.get("medicine-edit-form:submit")!({ preventDefault() {} });
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], "/api/medications/7");
  assert.equal(calls[0][1].method, "PUT");
  assert.deepEqual(JSON.parse(calls[0][1].body), {
    name: "Updated medicine", dosage: "2 tablets", instructions: "With food",
    startDate: "2026-12-15", endDate: "2026-12-20"
  });
  assert.equal(elements["stock-modal"].hidden, true);
  assert.ok(refreshes.includes("dashboard"));
  assert.ok(refreshes.includes("refills"));
  assert.equal(button.disabled, false);
});

test("Snooze matches the other actions on desktop and mobile", () => {
  assert.match(style, /\.schedule-table \.snooze-select\s*\{\s*min-height:\s*32px/);
  assert.match(responsive, /#schedule-table tbody td:nth-child\(6\) \.snooze-select\s*\{[^}]*min-height:\s*32px/);
  assert.match(responsive, /@media \(max-width: 540px\)[\s\S]*?#schedule-table tbody td:nth-child\(6\) \.snooze-select\s*\{[^}]*min-height:\s*30px/);
  assert.doesNotMatch(responsive, /\.snooze-select\s*\{\s*min-height:\s*44px/);
});

test("Today's Medicines renders an accessible compact trash action", () => {
  assert.match(app, /deleteBtn\.innerHTML = DELETE_ICON_SVG/);
  assert.match(app, /deleteBtn\.setAttribute\("title", "Delete medicine"\)/);
  assert.match(app, /deleteBtn\.setAttribute\("aria-label", translate\("dashboard\.deleteMedicine", \{ medicine: med\.name \}\)\)/);
  assert.match(style, /\.schedule-table \.medicine-delete-icon\s*\{[^}]*width:\s*32px;[^}]*height:\s*32px/);
  assert.match(responsive, /#schedule-table tbody td:nth-child\(6\) \.medicine-delete-icon\s*\{[^}]*flex:\s*0 0 32px/);
});

test("medicine trash action keeps confirmation and existing delete request", async () => {
  const attrs = new Map<string, string>();
  const button = { disabled: false, setAttribute: (key: string, value: string) => attrs.set(key, value),
    removeAttribute: (key: string) => attrs.delete(key) };
  let removed = false;
  const row = { tagName: "TR", style: { opacity: "", pointerEvents: "", transition: "" }, remove: () => { removed = true; } };
  const calls: any[] = [], toasts: string[] = [];
  let confirmations = 0;
  const start = app.indexOf("async function deleteMedication(");
  const end = app.indexOf("async function renderHistory()", start);
  const remove = runInNewContext(`let medsCache=[{id:7}],activeStockMedicineId=null;${app.slice(start, end)}\ndeleteMedication`, {
    confirm: () => { confirmations++; return true; },
    document: { querySelectorAll: (selector: string) => selector.startsWith("button.") ? [button] : [row], addEventListener: () => {} },
    API_BASE: "/api", authFetch: async (url: string, options: any) => {
      calls.push([url, options]); return { ok: true };
    },
    _cancelDoseTimersForMed: () => {}, invalidateDataCache: () => {},
    showToast: (message: string) => toasts.push(message), setTimeout: () => {}, console
  }) as (id: number) => Promise<void>;
  await remove(7);
  assert.equal(confirmations, 1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], "/api/medications/7");
  assert.equal(calls[0][1].method, "DELETE");
  assert.equal(removed, true);
  assert.equal(button.disabled, true);
  assert.equal(attrs.get("aria-busy"), "true");
  assert.match(toasts[0], /deleted successfully/);
});
