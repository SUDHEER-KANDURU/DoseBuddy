import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import { detectEmergencyRisk } from "../cloudflare-worker/emergency-risk.ts";

const frontend = new URL("../DoseBuddy_frontend/", import.meta.url);

test("reported urgent symptoms produce a structured signal; ordinary and negated mentions do not", () => {
  assert.deepEqual(detectEmergencyRisk("I have chest pain and trouble breathing"), { level: "POSSIBLE_EMERGENCY", source: "RULES" });
  assert.equal(detectEmergencyRisk("I have a mild headache for two days"), null);
  assert.equal(detectEmergencyRisk("I do not have chest pain"), null);
  assert.equal(detectEmergencyRisk("What are the signs of chest pain?"), null);
  assert.equal(detectEmergencyRisk("Imagine someone with chest pain"), null);
  assert.equal(detectEmergencyRisk("I am bleeding heavily" )?.level, "POSSIBLE_EMERGENCY");
  assert.equal(detectEmergencyRisk("My mother is unresponsive")?.level, "POSSIBLE_EMERGENCY");
  for (const report of ["I am having severe chest pain", "I cannot breathe", "Someone has collapsed",
    "I am experiencing severe bleeding", "I think I am having a stroke", "I need urgent medical assistance",
    "I am having a serious medical emergency"]) assert.equal(detectEmergencyRisk(report)?.level, "POSSIBLE_EMERGENCY", report);
  for (const question of ["Why does severe bleeding happen?", "In a hypothetical case, someone collapsed",
    "How can I recognize a stroke?", "For research, what is a medical emergency?"]) assert.equal(detectEmergencyRisk(question), null, question);
});

test("one Emergency Help action starts location search immediately and sends one alert", async () => {
  const app = await readFile(new URL("app.js", frontend), "utf8");
  const code = app.slice(app.indexOf("async function startEmergencyAlert()"), app.indexOf("async function emergencyApi("));
  let complete!: (value: unknown) => void;
  const calls: string[] = [];
  const ctx = vm.createContext({
    activeEmergencyId: null, emergencyRequestId: null, emergencyStartPromise: null,
    emergencyLocationWatch: null, emergencyPendingPosition: null, emergencyLastLocation: null,
    setTimeout: () => 0,
    crypto: { randomUUID: () => "b8bc8409-5c2e-474e-8215-2836a06d8c4e" },
    emergencyStatus: () => {}, acquireEmergencyLocation: (watch: boolean) => { calls.push(`location:${watch}`); return Promise.resolve(null); },
    emergencyApi: () => { calls.push("alert"); return new Promise(resolve => { complete = resolve; }); },
    refreshEmergencyEvent: async () => { calls.push("refresh"); }
  });
  vm.runInContext(code, ctx);
  const first = vm.runInContext("startEmergencyAlert()", ctx);
  const second = vm.runInContext("startEmergencyAlert()", ctx);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, ["location:false", "alert"]);
  complete({ eventId: "event-one", caregivers: 2, pushAccepted: 2, emailAccepted: 2 });
  await Promise.all([first, second]);
  assert.deepEqual(calls, ["location:false", "alert", "refresh"]);
  await vm.runInContext("startEmergencyAlert()", ctx);
  assert.equal(calls.filter(value => value === "alert").length, 1);
});

test("location arriving after alert dispatch updates the same event", async () => {
  const app = await readFile(new URL("app.js", frontend), "utf8");
  const code = app.slice(app.indexOf("async function sendEmergencyLocation("), app.indexOf("function emergencyPositionPoint("));
  const writes: string[] = [];
  const ctx = vm.createContext({ currentUser: { id: 1 }, emergencyAccountId: 1, emergencyPendingPosition: null,
    activeEmergencyId: null, emergencyLastLocation: null, emergencyLocationWritePending: false, emergencyPositionReceivedAt: 0, emergencyEl: () => ({ hidden: true }),
    emergencyPositionPoint: () => ({ latitude: 12.5, longitude: 77.6 }), emergencyStatus: () => {},
    discoverEmergencyHospitals: async () => {}, stopEmergencyLocationWatch: () => {},
    emergencyApi: async (path: string) => { writes.push(path); return { updated: true }; } });
  vm.runInContext(code, ctx);
  const position = { timestamp: Date.now(), coords: { latitude: 12.5, longitude: 77.6 } };
  await vm.runInContext(`sendEmergencyLocation(${JSON.stringify(position)})`, ctx);
  assert.equal(writes.length, 0);
  assert.equal(vm.runInContext("emergencyPendingPosition.timestamp", ctx), position.timestamp);
  vm.runInContext('activeEmergencyId = "event-one"', ctx);
  await vm.runInContext(`sendEmergencyLocation(${JSON.stringify(position)})`, ctx);
  assert.deepEqual(writes, ["events/event-one/location"]);
});

test("opening Emergency Help after refresh reuses an active event without a second alert", async () => {
  const app = await readFile(new URL("app.js", frontend), "utf8");
  const code = app.slice(app.indexOf("async function openEmergencyHelp("), app.indexOf("async function emergencyApi("));
  const modal = { hidden: true };
  const calls: string[] = [];
  const ctx = vm.createContext({ currentUser: { id: 1, role: "PATIENT" }, document: { activeElement: { focus() {} } },
    emergencyPreviousFocus: null, emergencyAccountId: 1, activeEmergencyId: null, emergencyRequestId: null,
    emergencyLastLocation: null, emergencyPendingPosition: null, emergencyHospitalSearch: { key: "", at: 0 },
    emergencyRefreshTimer: null, emergencyStartPromise: null,
    emergencyEl: (id: string) => id === "emergency-help" ? modal : { hidden: true, focus() {}, replaceChildren() {} },
    loadEmergencyCallingRegion: () => {}, loadPatientEmergencyEvents: () => {}, refreshEmergencyEvent: () => { calls.push("refresh"); },
    emergencyApi: async (path: string) => { calls.push(path); return { events: [{ id: "existing-event", status: "ACTIVE" }] }; },
    stopEmergencyLocationWatch: () => {}, clearInterval: () => {}, setInterval: () => 1, crypto: { randomUUID: () => "new-event" },
    acquireEmergencyLocation: () => {}, emergencyStatus: () => {} });
  vm.runInContext(code, ctx);
  await vm.runInContext("openEmergencyHelp(null, true)", ctx);
  assert.equal(vm.runInContext("activeEmergencyId", ctx), "existing-event");
  assert.deepEqual(calls, ["events", "refresh", "refresh"]);
});

test("location permission denial leaves a clear status without blocking emergency actions", async () => {
  const app = await readFile(new URL("app.js", frontend), "utf8");
  const code = app.slice(app.indexOf("function acquireEmergencyLocation("), app.indexOf("async function discoverEmergencyHospitals("));
  const statuses: string[] = [];
  const fallback = { hidden: true };
  const ctx = vm.createContext({ emergencyPendingPosition: null, emergencyPermissionDenied: false, navigator: { geolocation: { getCurrentPosition: (_success: unknown, error: (value: unknown) => void) => error({ code: 1 }) } },
    emergencyStatus: (_id: string, message: string) => statuses.push(message), emergencyEl: () => fallback, sendEmergencyLocation: () => {}, stopEmergencyLocationWatch: () => {} });
  vm.runInContext(code, ctx);
  vm.runInContext("acquireEmergencyLocation(false)", ctx);
  assert.ok(statuses.some(message => /permission denied.*Calling and caregiver alerts still work/.test(message)));
  assert.equal(fallback.hidden, false);
});

test("automatic hospital listings provide directions for every result", async () => {
  const app = await readFile(new URL("app.js", frontend), "utf8");
  const code = app.slice(app.indexOf("async function discoverEmergencyHospitals("), app.indexOf("async function loadCaregiverEmergencyEvents("));
  const results: any[] = [];
  const root = { replaceChildren() { results.length = 0; }, append(row: unknown) { results.push(row); } };
  const createElement = (tag: string) => ({ tag, children: [] as any[], append(...children: any[]) { this.children.push(...children); } });
  const ctx = vm.createContext({
    emergencyHospitalSearch: { key: "", at: 0 }, currentUser: { id: 1 }, emergencyEl: () => root, emergencyStatus: () => {},
    document: { createElement }, API_BASE: "/api",
    authFetch: async () => ({ ok: true, json: async () => ({ hospitals: [
      { name: "A", address: "Road A", latitude: 12.5, longitude: 77.6 },
      { name: "B", address: "Road B" }
    ] }) })
  });
  vm.runInContext(code, ctx);
  await vm.runInContext("discoverEmergencyHospitals({latitude:12.5,longitude:77.6})", ctx);
  assert.equal(results.length, 2);
  for (const row of results) {
    const direction = row.children.find((child: any) => child.textContent === "Directions");
    assert.match(direction?.href || "", /^https:\/\/www\.google\.com\/maps\/dir\/\?api=1&destination=/);
  }
});

test("caregiver map labels current and stale coordinates accurately", async () => {
  const app = await readFile(new URL("app.js", frontend), "utf8");
  const code = app.slice(app.indexOf("function emergencyLocationLabel("), app.indexOf("function stopEmergencyLocationWatch("));
  const ctx = vm.createContext({}); vm.runInContext(code, ctx);
  const recent = { locationSharingActive: true, latitude: 12.5, longitude: 77.6, accuracyMeters: 35,
    locationUpdatedAt: new Date().toISOString() };
  const freshLabel = vm.runInContext(`emergencyLocationLabel(${JSON.stringify(recent)})`, ctx);
  assert.match(freshLabel, /Live location.*accuracy ±35 m/);
  const stale = { ...recent, locationUpdatedAt: new Date(Date.now() - 10 * 60_000).toISOString() };
  assert.match(vm.runInContext(`emergencyLocationLabel(${JSON.stringify(stale)})`, ctx), /Last known location; updates may have stopped/);
  assert.equal(vm.runInContext(`emergencyLocationLabel(${JSON.stringify({ ...recent, locationSharingActive: false })})`, ctx), "Location unavailable or expired");
});

test("caregiver account map updates and removes its marker when sharing stops", async () => {
  const app = await readFile(new URL("app.js", frontend), "utf8");
  const code = app.slice(app.indexOf("async function renderCaregiverAccountLocation("), app.indexOf("async function loadPatientEmergencyEvents("));
  const nodes: Record<string, any> = {
    "caregiver-account-emergency-detail": { hidden: true },
    "caregiver-account-emergency-status": { textContent: "" },
    "caregiver-account-emergency-directions": { hidden: true, href: "" }
  };
  const moves: number[][] = [];
  const marker = { setLatLng(point: number[]) { moves.push(point); }, remove() { moves.push([]); }, addTo() { return this; } };
  const map = { setView(point: number[]) { moves.push(point); return this; }, invalidateSize() {} };
  const leaflet = { map: () => map, tileLayer: () => ({ addTo() {} }), marker: () => marker };
  const ctx = vm.createContext({ emergencyEl: (id: string) => nodes[id], emergencyLocationLabel: () => "Live location",
    ensureLeaflet: async () => leaflet, caregiverAccountMap: null, caregiverAccountMarker: null });
  vm.runInContext(code, ctx);
  const event = { patientName: "A", locationSharingActive: true, latitude: 12.5, longitude: 77.6,
    locationUpdatedAt: new Date().toISOString() };
  await vm.runInContext(`renderCaregiverAccountLocation(${JSON.stringify(event)})`, ctx);
  assert.match(nodes["caregiver-account-emergency-directions"].href, /destination=12\.5,77\.6/);
  await vm.runInContext(`renderCaregiverAccountLocation(${JSON.stringify({ ...event, latitude: 12.6 })})`, ctx);
  assert.ok(moves.some(point => point[0] === 12.6));
  await vm.runInContext(`renderCaregiverAccountLocation(${JSON.stringify({ ...event, locationSharingActive: false })})`, ctx);
  assert.equal(nodes["caregiver-account-emergency-directions"].hidden, true);
  assert.ok(moves.some(point => point.length === 0));
});

test("caregiver account clears a previously shown map when access fails", async () => {
  const app = await readFile(new URL("app.js", frontend), "utf8");
  const code = app.slice(app.indexOf("async function loadCaregiverEmergencyEvents()"), app.indexOf("async function renderCaregiverAccountLocation("));
  let removed = 0;
  const nodes: Record<string, any> = {
    "emergency-caregiver-events": { textContent: "" },
    "caregiver-account-emergencies": { textContent: "Old patient", replaceChildren() { this.textContent = ""; } },
    "caregiver-account-emergency-detail": { hidden: false },
    "caregiver-account-emergency-directions": { hidden: false }
  };
  const ctx = vm.createContext({ emergencyEl: (id: string) => nodes[id], currentUser: { id: 1, role: "CAREGIVER" },
    caregiverAccountOwnerId: 1, caregiverAccountSelectedEventId: "old-event",
    caregiverAccountMarker: { remove() { removed++; } }, emergencyApi: async () => { throw new Error("Access revoked"); } });
  vm.runInContext(code, ctx);
  await vm.runInContext("loadCaregiverEmergencyEvents()", ctx);
  assert.equal(nodes["caregiver-account-emergency-detail"].hidden, true);
  assert.equal(nodes["caregiver-account-emergency-directions"].hidden, true);
  assert.equal(removed, 1);
  assert.doesNotMatch(nodes["caregiver-account-emergencies"].textContent, /Old patient/);
});

test("emergency UI opens from the sidebar above Logout without a caregiver selector", async () => {
  const [html, app] = await Promise.all([
    readFile(new URL("index.html", frontend), "utf8"),
    readFile(new URL("app.js", frontend), "utf8")
  ]);
  assert.match(html, /class="sidebar-link emergency-help-trigger" data-emergency-open/);
  const sidebarFooter = html.slice(html.indexOf('class="sidebar-footer"'), html.indexOf('</aside>'));
  assert.ok(sidebarFooter.indexOf('data-emergency-open') < sidebarFooter.indexOf('id="menu-logout-btn"'));
  assert.equal((html.match(/data-emergency-open/g) || []).length, 1);
  assert.doesNotMatch(html, /emergency-mobile-nav|emergency-mobile-trigger/);
  assert.match(html, /id="emergency-help"[^>]*role="dialog"/);
  assert.doesNotMatch(html, /id="emergency-alert-caregivers"|id="emergency-share-location"|id="emergency-link-caregiver"/);
  assert.doesNotMatch(html.slice(html.indexOf('id="emergency-help"')), /id="emergency-profile-save"/);
  assert.doesNotMatch(html, /id="ai-emergency-caregiver-select"/);
  assert.match(app, /data\.riskSignal\?\.level === "POSSIBLE_EMERGENCY"/);
  assert.match(app, /openEmergencyHelp\(null, true\)/);
  assert.match(app, /emergencyRequestId \|\|= crypto\.randomUUID\(\)/);
  assert.match(app, /loadEmergencyCallingRegion\(\)/);
  assert.match(html, /id="emergency-call-ambulance"/);
  assert.doesNotMatch(html, /id="emergency-region"/);
  assert.match(html, /id="caregiver-account-emergency-map"/);
  assert.match(app, /shareLocation: true/);
  assert.match(app, /acquireEmergencyLocation\(true\)/);
});
