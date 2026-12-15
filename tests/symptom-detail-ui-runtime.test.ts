import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const source = readFileSync(new URL("../DoseBuddy_frontend/app.js", import.meta.url), "utf8");

class Element {
  children: Element[] = [];
  textContent = "";
  className = "";
  hidden = false;
  attributes = new Map<string, string>();
  listeners = new Map<string, () => void>();
  tag: string;
  constructor(tag = "div") { this.tag = tag; }
  append(...nodes: Element[]) { this.children.push(...nodes); }
  replaceChildren(...nodes: Element[]) { this.children = nodes; }
  setAttribute(name: string, value: string) { this.attributes.set(name, value); }
  addEventListener(name: string, listener: () => void) { this.listeners.set(name, listener); }
}

function documentWith(elements: Record<string, Element>) {
  return { getElementById: (id: string) => elements[id] || null, createElement: (tag: string) => new Element(tag) };
}

test("Recent Symptoms renders a compact info control bound to the selected record ID", async () => {
  const section = new Element(), content = new Element();
  let requestedId: number | null = null;
  let deletedId: number | null = null;
  const code = source.slice(source.indexOf("async function refreshQuickSymptomSection()"), source.indexOf("let symptomDetailRequestId = 0;"));
  const refresh = runInNewContext(`${code}\nrefreshQuickSymptomSection`, {
    document: documentWith({ "quick-symptom-recent": section, "quick-symptom-recent-content": content }),
    currentUser: { role: "PATIENT" }, API_BASE: "/api",
    authFetch: async () => ({ ok: true, json: async () => [{ id: 37, symptom: "<img src=x>", severity: 4, onsetAt: "2026-12-14T09:00:00Z", timeZone: "UTC", notes: "<script>unsafe</script>" }] }),
    formatQuickSymptomTime: () => "recorded time", openSymptomDetail: (id: number) => { requestedId = id; },
    confirmQuickSymptomDelete: (id: number) => { deletedId = id; }, DELETE_ICON_SVG: "<svg></svg>"
  }) as () => Promise<void>;
  await refresh();
  assert.equal(section.hidden, false);
  assert.equal(content.children[0]?.tag, "ul", JSON.stringify(content.children));
  const item = content.children[0]?.children[0];
  const summary = item?.children[0], actions = item?.children[1];
  assert.equal(summary?.className, "quick-symptom-summary");
  assert.equal(actions?.className, "quick-symptom-actions");
  assert.equal(actions?.children.length, 2);
  const [details, remove] = actions?.children || [];
  assert.equal(details?.textContent, "i");
  assert.equal(details?.attributes.get("title"), "View symptom details");
  details?.listeners.get("click")?.();
  remove?.listeners.get("click")?.();
  assert.equal(requestedId, 37);
  assert.equal(deletedId, 37);
  assert.equal(summary?.children[0].textContent, "<img src=x>", "symptom text stays text, not markup");
  assert.equal(summary?.children.some(node => node.textContent.includes("<script>")), false, "private notes stay in the detail view");
});

test("Details loads through the authenticated route, renders notes as text, and handles missing markup", async () => {
  const body = new Element(), modal = new Element();
  const urls: string[] = [], toasts: string[] = [], opened: string[] = [];
  const elements: Record<string, Element> = { "symptom-detail-body": body, "symptom-detail-modal": modal };
  const code = source.slice(source.indexOf("let symptomDetailRequestId = 0;"), source.indexOf("async function submitQuickSymptom"));
  const open = runInNewContext(`${code}\nopenSymptomDetail`, {
    document: documentWith(elements), API_BASE: "/api",
    authFetch: async (url: string) => { urls.push(url); return { ok: true, json: async () => ({ id: 37, symptom: "Headache", severity: 4, onsetAt: "2026-12-14T09:00:00Z", timeZone: "UTC", notes: "<script>unsafe</script>" }) }; },
    formatQuickSymptomTime: () => "recorded time", openModal: (id: string) => opened.push(id),
    showToast: (message: string) => toasts.push(message)
  }) as (id: number) => Promise<void>;
  await open(37);
  assert.deepEqual(urls, ["/api/quick-symptoms/37"]);
  assert.deepEqual(opened, ["symptom-detail-modal"]);
  const note = body.children[0]?.children.find(node => node.tag === "dd" && node.textContent.includes("<script>"));
  assert.equal(note?.textContent, "<script>unsafe</script>");
  assert.equal(body.attributes.get("aria-busy"), "false");
  delete elements["symptom-detail-modal"];
  await open(37);
  assert.equal(urls.length, 1, "missing modal must not send a request");
  assert.match(toasts[0], /unavailable/);
});

test("Edit opens the existing symptom in the saved time zone and keeps its medicine link", () => {
  const ids = ["quick-symptom-capture", "quick-symptom-modal", "quick-symptom-severity",
    "quick-symptom-severity-value", "quick-symptom-notes-count", "quick-symptom-title",
    "quick-symptom-save", "quick-symptom-text", "quick-symptom-onset",
    "quick-symptom-notes", "quick-symptom-zone-note"];
  const elements = Object.fromEntries(ids.map(id => [id, { value: "", textContent: "", dataset: {}, reset() {}, focus() {} }]));
  const opened: string[] = [];
  const chosen: unknown[][] = [];
  const start = source.indexOf("function openQuickSymptomModal(");
  const end = source.indexOf("function formatQuickSymptomTime(", start);
  const control = runInNewContext(`let quickSymptomSubmitInFlight=false,quickSymptomEditId=null,quickSymptomEditZone=null;${source.slice(start, end)}\n({open:openQuickSymptomModal,editId:()=>quickSymptomEditId})`, {
    document: { getElementById: (id: string) => elements[id] || null },
    currentUser: { role: "PATIENT" }, QUICK_SYMPTOM_MODAL_ID: "quick-symptom-modal",
    quickSymptomZone: () => "UTC", setQuickSymptomStatus: () => {}, setQuickSymptomLocalNow: () => {},
    formatWallDateTime: (_: string, zone: string) => `local-in-${zone}`,
    openModal: (id: string) => opened.push(id), setTimeout: () => {},
    loadQuickSymptomMedications: (...args: unknown[]) => chosen.push(args)
  }) as { open: (entry?: any) => void; editId: () => number | null };
  control.open({ id: 37, symptom: "Headache", severity: 4, onsetAt: "2026-12-14T09:00:00Z",
    timeZone: "Asia/Kolkata", medicationId: 7, medicationName: "Test medicine", notes: "Private note" });
  assert.equal(control.editId(), 37);
  assert.equal(elements["quick-symptom-title"].textContent, "Edit symptom");
  assert.equal(elements["quick-symptom-text"].value, "Headache");
  assert.equal(elements["quick-symptom-onset"].value, "local-in-Asia/Kolkata");
  assert.deepEqual(chosen, [[7, "Test medicine"]]);
  assert.deepEqual(opened, ["quick-symptom-modal"]);
  control.open();
  assert.equal(control.editId(), null, "new record must leave edit mode");
});

test("Delete uses the selected ID once, closes confirmation, and refreshes the list", async () => {
  const status = { textContent: "" }, button = { disabled: false }, modal = { dataset: { submitting: "false" } };
  const opened: string[] = [], closed: string[] = [], urls: string[] = [], toasts: string[] = [];
  let refreshes = 0;
  const start = source.indexOf("function confirmQuickSymptomDelete(");
  const end = source.indexOf("async function submitQuickSymptom", start);
  const control = runInNewContext(`let selectedQuickSymptom=null;${source.slice(start, end)}\n({confirm:confirmQuickSymptomDelete,remove:deleteSelectedQuickSymptom,selected:()=>selectedQuickSymptom})`, {
    document: { getElementById: (id: string) => ({ "symptom-delete-confirm": button, "symptom-delete-modal": modal, "symptom-delete-status": status })[id] || null },
    API_BASE: "/api", authFetch: async (url: string, options: any) => {
      urls.push(`${options.method} ${url}`); return { ok: true };
    },
    openModal: (id: string) => opened.push(id), closeModal: (id: string) => closed.push(id),
    showToast: (message: string) => toasts.push(message),
    refreshQuickSymptomSection: () => { refreshes++; }
  }) as { confirm: (id: number) => void; remove: () => Promise<void>; selected: () => unknown };
  control.confirm(37);
  assert.deepEqual(opened, ["symptom-delete-modal"]);
  await control.remove();
  await control.remove();
  assert.deepEqual(urls, ["DELETE /api/quick-symptoms/37"]);
  assert.deepEqual(closed, ["symptom-delete-modal"]);
  assert.equal(refreshes, 1);
  assert.equal(control.selected(), null);
  assert.match(toasts[0], /deleted/);
});

test("saving an edited symptom sends PUT with the original time zone and refreshed details", async () => {
  const fields: Record<string, any> = {
    "quick-symptom-text": { value: "Body ache" },
    "quick-symptom-severity": { value: "6" },
    "quick-symptom-onset": { value: "2026-12-14T15:30" },
    "quick-symptom-medication": { value: "7" },
    "quick-symptom-notes": { value: "Improving" },
    "quick-symptom-save": { disabled: false, textContent: "" },
    "quick-symptom-modal": { dataset: {} },
    "quick-symptom-capture": { querySelectorAll: () => [] }
  };
  const calls: Array<[string, any]> = [], closed: string[] = [], toasts: string[] = [];
  let refreshes = 0;
  const start = source.indexOf("async function submitQuickSymptom(");
  const end = source.indexOf("function setupQuickSymptomLogging()", start);
  const submit = runInNewContext(`let quickSymptomSubmitInFlight=false,quickSymptomEditId=37,quickSymptomEditZone="Asia/Kolkata";${source.slice(start, end)}\nsubmitQuickSymptom`, {
    document: { getElementById: (id: string) => fields[id] || null },
    QUICK_SYMPTOM_MODAL_ID: "quick-symptom-modal", API_BASE: "/api",
    quickSymptomZone: () => "UTC", wallTimeToIso: () => "2026-12-14T10:00:00.000Z",
    setQuickSymptomStatus: () => {},
    authFetch: async (url: string, options: any) => { calls.push([url, options]); return { ok: true, json: async () => ({ id: 37 }) }; },
    closeModal: (id: string) => closed.push(id), showToast: (message: string) => toasts.push(message),
    refreshQuickSymptomSection: () => { refreshes++; }
  }) as (event: { preventDefault: () => void }) => Promise<void>;
  await submit({ preventDefault() {} });
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], "/api/quick-symptoms/37");
  assert.equal(calls[0][1].method, "PUT");
  assert.deepEqual(JSON.parse(calls[0][1].body), {
    symptom: "Body ache", severity: 6, onsetAt: "2026-12-14T10:00:00.000Z",
    timeZone: "Asia/Kolkata", medicationId: 7, notes: "Improving"
  });
  assert.deepEqual(closed, ["quick-symptom-modal"]);
  assert.equal(refreshes, 1);
  assert.match(toasts[0], /updated/);
});
