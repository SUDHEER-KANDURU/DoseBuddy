import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";

const app = await readFile(new URL("../DoseBuddy_frontend/app.js", import.meta.url), "utf8");
const html = await readFile(new URL("../DoseBuddy_frontend/index.html", import.meta.url), "utf8");
const css = await readFile(new URL("../DoseBuddy_frontend/polish.css", import.meta.url), "utf8");

test("Emergency Help owns the only chat entry and conversation", () => {
  assert.doesNotMatch(html, /id="caregiver-chat-dashboard"|data-view="caregiver-chat-view"/);
  assert.match(html, /id="emergency-chat-panel"/);
  assert.match(html.slice(html.indexOf('id="emergency-help"')), /id="caregiver-chat-messages"/);
  assert.equal((html.match(/data-chat-open/g) || []).length, 1);
  assert.match(app, /function syncCaregiverEmergencyChat\(event\)/);
  assert.doesNotMatch(app.slice(app.indexOf("function showAppViews()"), app.indexOf("function setupAuthView()")), /loadCaregiverChat\(/);
  assert.doesNotMatch(html, /Open full chat|id="emergency-location-retry"|id="emergency-location-note"/);
  assert.doesNotMatch(app, /switchView\("caregiver-chat-view"\)/);
  assert.doesNotMatch(html, /id="caregiver-chat-open"|id="caregiver-account-emergency-open"/);
  assert.match(css, /body\.dark-mode \.emergency-help #caregiver-chat-send \{ background: var\(--accent\)/);
});

test("caregiver dashboard shows a scoped active emergency and dismisses its popup", async () => {
  const start = app.indexOf("function dismissCaregiverDashboardEmergency()");
  const end = app.indexOf("function emergencyEl(id)", start);
  assert.ok(start > 0 && end > start);
  const popup = { hidden: true };
  const text = { textContent: "" };
  const elements: Record<string, any> = {
    "caregiver-emergency-popup": popup,
    "caregiver-emergency-popup-text": text,
    "dashboard-view": { classList: { contains: () => true } }
  };
  const dismissed = new Map<string, string>();
  const event = { id: "00000000-0000-4000-8000-000000000001", status: "ACTIVE", patientName: "Test Patient", createdAt: "2027-01-01T12:00:00Z" };
  const context = vm.createContext({
    currentUser: { id: 45, role: "CAREGIVER" }, caregiverDashboardEmergencyPromise: null,
    caregiverDashboardEmergencyEvent: null,
    document: { visibilityState: "visible" }, emergencyEl: (id: string) => elements[id],
    emergencyApi: async () => ({ events: [event] }),
    sessionStorage: { getItem: (key: string) => dismissed.get(key) || null, setItem: (key: string, value: string) => dismissed.set(key, value) }
  });
  vm.runInContext(`${app.slice(start, end)}; globalThis.refresh = refreshCaregiverDashboardEmergency; globalThis.dismiss = dismissCaregiverDashboardEmergency`, context);
  await (context as any).refresh();
  assert.equal(popup.hidden, false);
  assert.match(text.textContent, /Test Patient may need urgent help/);
  (context as any).dismiss();
  assert.equal(popup.hidden, true);
  await (context as any).refresh();
  assert.equal(popup.hidden, true);
  assert.equal(dismissed.get("dosebuddy-emergency-dismissed-45-00000000-0000-4000-8000-000000000001"), "1");
});

test("caregiver chat appears only inside an active patient's emergency", () => {
  const source = app.slice(app.indexOf("function syncCaregiverEmergencyChat("), app.indexOf("async function renderCaregiverEmergencyEvent("));
  const panel = { hidden: true };
  const messages = { replaceChildren() {} };
  const peer = { textContent: "" };
  const form = { hidden: false };
  let loaded = 0;
  const context = vm.createContext({
    currentUser: { id: 45, role: "CAREGIVER" },
    caregiverChatOwnerId: 45, caregiverChatEventId: null, caregiverChatTargetPatientId: null,
    caregiverChatSelectedId: null, caregiverChatMessages: [], caregiverChatThreads: [], caregiverChatHasOlder: false, caregiverChatPending: null,
    emergencyEl: () => panel, caregiverChatReset: () => { throw new Error("unexpected account reset"); },
    caregiverChatNode: (id: string) => id === "caregiver-chat-messages" ? messages : id === "caregiver-chat-peer" ? peer : id === "caregiver-chat-form" ? form : null,
    loadCaregiverChat: async () => { loaded++; }
  });
  vm.runInContext(`${source}; globalThis.sync = syncCaregiverEmergencyChat`, context);
  const active = { id: "event-1", patientId: 17, status: "ACTIVE" };
  (context as any).sync(active);
  assert.equal(panel.hidden, false);
  assert.equal(context.caregiverChatTargetPatientId, 17);
  assert.equal(loaded, 1);
  (context as any).sync(active);
  assert.equal(loaded, 1);
  (context as any).sync({ ...active, status: "RESOLVED" });
  assert.equal(panel.hidden, true);
  assert.equal(context.caregiverChatTargetPatientId, null);
  (context as any).sync({ id: "event-2", patientId: 29, status: "ACTIVE" });
  assert.equal(context.caregiverChatTargetPatientId, 29);
  assert.equal(loaded, 2);
});

test("chat setup failure replaces the loading label with an actionable state", async () => {
  const source = app.slice(app.indexOf("async function loadCaregiverChat(force = false)"), app.indexOf('document.addEventListener("DOMContentLoaded", () => {', app.indexOf("async function loadCaregiverChat(force = false)")));
  const nodes: Record<string, any> = {
    "caregiver-chat-state": { textContent: "" },
    "caregiver-chat-peer": { textContent: "Loading conversation…" },
    "caregiver-chat-messages": { textContent: "" },
    "caregiver-chat-form": { hidden: false }
  };
  const context = vm.createContext({ currentUser: { id: 45, role: "CAREGIVER" },
    caregiverChatTargetPatientId: 17, caregiverChatOwnerId: 45, caregiverChatLoading: false,
    caregiverChatLoadQueued: false, caregiverChatThreads: [],
    caregiverChatIsOpen: () => true, caregiverChatNode: (id: string) => nodes[id],
    caregiverChatApi: async () => { throw new Error("Chat is being set up. Please try again later."); }
  });
  vm.runInContext(`${source}; globalThis.load = loadCaregiverChat`, context);
  await (context as any).load(true);
  assert.equal(nodes["caregiver-chat-peer"].textContent, "Conversation unavailable");
  assert.match(nodes["caregiver-chat-messages"].textContent, /Please try again later/);
  assert.equal(nodes["caregiver-chat-form"].hidden, true);
});

test("Emergency Help chat card opens the existing conversation without closing the dialog", () => {
  const start = app.indexOf("    const open = event => {", app.indexOf("function caregiverChatIsOpen()"));
  const end = app.indexOf('    caregiverChatNode("caregiver-chat-older")', start);
  assert.ok(start > 0 && end > start);
  const panel = { hidden: true };
  const modal = { hidden: false };
  const button = { expanded: "false", setAttribute(_name: string, value: string) { this.expanded = value; }, addEventListener() {} };
  let loaded = 0;
  const context = vm.createContext({
    currentUser: { role: "PATIENT" },
    caregiverChatNode: (id: string) => id === "emergency-help" ? modal : id === "emergency-chat-panel" ? panel : id === "caregiver-chat-title" ? { scrollIntoView() {} } : null,
    document: { querySelectorAll: () => [button] },
    closeEmergencyHelp: () => { throw new Error("chat must not close emergency help"); },
    switchView: () => { throw new Error("chat must not navigate to another page"); },
    loadCaregiverChat: async () => { loaded++; }
  });
  vm.runInContext(`${app.slice(start, end)}; globalThis.openChat = open`, context);
  vm.runInContext('openChat({currentTarget:{closest:()=>null}})', context);
  assert.equal(panel.hidden, false);
  assert.equal(modal.hidden, false);
  assert.equal(button.expanded, "true");
  assert.equal(loaded, 1);
});

test("shared chat renders sender and receiver text safely with timestamps", () => {
  const source = app.slice(app.indexOf("function renderCaregiverChatMessages()"), app.indexOf("async function loadCaregiverChatMessages("));
  assert.ok(source.startsWith("function renderCaregiverChatMessages()"));
  const root = { scrollHeight: 0, scrollTop: 0, clientHeight: 300, children: [] as any[], textContent: "",
    replaceChildren() { this.children = []; this.textContent = ""; }, append(child: any) { this.children.push(child); } };
  const createElement = () => ({ className: "", textContent: "", children: [] as any[], append(...children: any[]) { this.children.push(...children); } });
  const context = vm.createContext({ document: { createElement }, caregiverChatNode: () => root,
    caregiverChatThreads: [{ relationshipId: 10 }], caregiverChatSelectedId: 10, caregiverChatPending: null,
    caregiverChatMessages: [
      { id: 1, senderId: 1, body: "<script>unsafe</script>", createdAt: "2027-01-01T08:00:00.000Z", readAt: null },
      { id: 2, senderId: 2, body: "I am here", createdAt: "2027-01-01T08:01:00.000Z", readAt: null }
    ], currentUser: { id: 1 } });
  vm.runInContext(`${source}; renderCaregiverChatMessages()`, context);
  assert.equal(root.children.length, 2);
  assert.match(root.children[0].className, /own/);
  assert.match(root.children[1].className, /peer/);
  assert.equal(root.children[0].children[0].textContent, "<script>unsafe</script>");
  assert.match(root.children[0].children[1].textContent, /Sent/);
  assert.match(root.children[1].children[1].textContent, /2027/);
});
