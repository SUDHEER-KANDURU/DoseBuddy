import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";

const app = await readFile(new URL("../DoseBuddy_frontend/app.js", import.meta.url), "utf8");
const contextCode = app.slice(app.indexOf("// A caregiver's email field"), app.indexOf("const ACTIVITY_TYPES"));
const seriesCode = app.slice(app.indexOf("function adherenceSeries("), app.indexOf("async function renderReports("));
const activityDateCode = app.slice(app.indexOf("function getActivityDateGroup("), app.indexOf("async function renderRecentActivity("));
const chatResponseCode = app.slice(app.indexOf("function handleAiResponse("), app.indexOf("async function assessImmediateEmergency("));
const sendChatCode = app.slice(app.indexOf("async function sendChatMessage("), app.indexOf("function handleAiResponse("));

test("dashboard startup imports the locale helper used by its greeting", () => {
  assert.match(app, /import \{[^}]*\bgetLanguageInfo\b[^}]*\} from "\.\/localization\.js"/);
  assert.match(app, /function updateGreeting\(\)[\s\S]*?getLanguageInfo\(\)\.locale/);
  assert.match(app, /showScheduleError\("Could not load medicines from server/);
});

test("patient selection accepts only active relationship API rows and survives reload", async () => {
  const saved = new Map<string, string>();
  const note: any = { textContent: "", replaceChildren() {}, append(child: any) { this.child = child; } };
  const patients = [
    { patientId: 17, patientName: "First", viewMedicationSchedule: true, viewAdherenceHistory: false, patientTimeZone: "Asia/Kolkata" },
    { patientId: 29, patientName: "Second", viewMedicationSchedule: true, viewAdherenceHistory: true, patientTimeZone: "UTC" }
  ];
  const ctx = vm.createContext({
    currentUser: { id: 5, role: "CAREGIVER", patientEmail: "legacy@example.test" },
    API_BASE: "/api",
    authFetch: async () => ({ ok: true, json: async () => patients }),
    localStorage: { getItem: (key: string) => saved.get(key) ?? null, setItem: (key: string, value: string) => saved.set(key, value) },
    document: { getElementById: () => note, createElement: (tag: string) => ({ tag, textContent: "", append(child: any) { this.child = child; }, setAttribute() {}, add(option: any) { (this.options ||= []).push(option); }, addEventListener() {} }) },
    Option: class { text: string; value: string; constructor(text: string, value: string) { this.text = text; this.value = value; } },
    Number, String,
    reminderZone: () => "UTC"
  });
  vm.runInContext(contextCode, ctx);
  assert.equal((await vm.runInContext("resolveDashboardPatient()", ctx)).id, 17);
  saved.set("dosebuddy.selectedPatient.5", "29");
  const restored = await vm.runInContext("resolveDashboardPatient()", ctx);
  assert.equal(restored.id, 29);
  assert.equal(restored.timeZone, "UTC");
  patients.splice(1);
  assert.equal((await vm.runInContext("resolveDashboardPatient()", ctx)).id, 17, "revoked selection is rejected");
  patients.splice(0);
  assert.equal(await vm.runInContext("resolveDashboardPatient()", ctx), null, "legacy email cannot authorize access");
});

test("an in-flight caregiver response cannot attach the old patient's ID after account switch", async () => {
  let release!: (response: unknown) => void;
  const pending = new Promise(resolve => { release = resolve; });
  const note: any = { textContent: "", replaceChildren() {}, append() {} };
  const ctx = vm.createContext({
    currentUser: { id: 5, role: "CAREGIVER" }, API_BASE: "/api",
    authFetch: () => pending,
    localStorage: { getItem: () => null },
    document: { getElementById: () => note },
    reminderZone: () => "UTC"
  });
  vm.runInContext(contextCode, ctx);
  const resolving = vm.runInContext("resolveDashboardPatient()", ctx);
  ctx.currentUser = { id: 6, role: "CAREGIVER" };
  release({ ok: true, json: async () => [{ patientId: 42, viewMedicationSchedule: true }] });
  assert.equal(await resolving, null);
  assert.equal(note.textContent, "");
});

test("weekly adherence maps the server's patient-zone dates without device-zone buckets", () => {
  const ctx = vm.createContext({ Number, String, Array });
  vm.runInContext(seriesCode, ctx);
  const result = vm.runInContext(`adherenceSeries([
    {date:"2026-12-24",takenCount:1,missedCount:2},
    {date:"2026-12-25",takenCount:0,missedCount:1}
  ])`, ctx);
  assert.deepEqual([...result.labels], ["12-24", "12-25"]);
  assert.deepEqual([...result.taken], [1, 0]);
  assert.deepEqual([...result.missed], [2, 1]);
  const monthly = vm.runInContext('adherenceSeries([{date:"2025-12",taken:1,missed:2},{date:"2026-12",taken:3,missed:4}])', ctx);
  assert.deepEqual([...monthly.labels], ["2025-12", "2026-12"], "all-time monthly labels keep their year");
});

test("recent activity groups events by the selected patient's calendar day", () => {
  const ctx = vm.createContext({
    reminderZone: () => "UTC",
    reminderLocalParts: (instant: Date, zone: string) => {
      const parts = new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date(instant));
      const part = (name: string) => parts.find(item => item.type === name)!.value;
      return { date: `${part("year")}-${part("month")}-${part("day")}` };
    }
  });
  vm.runInContext(activityDateCode, ctx);
  const now = new Date("2026-12-25T00:30:00Z");
  const today = ctx.getActivityDateGroup("2026-12-24T23:50:00Z", "America/Los_Angeles", now);
  const yesterday = ctx.getActivityDateGroup("2026-12-24T01:00:00Z", "America/Los_Angeles", now);
  assert.equal(today, "Today");
  assert.equal(yesterday, "Yesterday");
});

test("assistant removes the pending row before appending one final answer", () => {
  const events: string[] = [];
  const ctx = vm.createContext({
    hideChatThinking: () => events.push("hide"),
    addChatMessage: (_role: string, message: string) => events.push(message),
    addQuestionOptions: () => events.push("options"),
    showEmergencyAssistance: () => events.push("emergency")
  });
  vm.runInContext(chatResponseCode, ctx);
  vm.runInContext('handleAiResponse({message:"Answer"})', ctx);
  assert.deepEqual(events, ["hide", "Answer"]);
  events.length = 0;
  vm.runInContext('handleAiResponse({message:"Follow-up",questions:["one"]})', ctx);
  assert.deepEqual(events, ["hide", "Follow-up", "options"]);
});

test("assistant request clears loading on success and network failure", async () => {
  const run = async (fail: boolean) => {
    const events: string[] = [];
    const input = { value: "Question", dispatchEvent() {} };
    const ctx = vm.createContext({
      document: { getElementById: (id: string) => id === "ai-chat-input" ? input : { querySelector: () => null } },
      aiConversationState: { isProcessing: false, history: [], conversationId: "test", state: {} },
      aiConversationGeneration: 0,
      updateSendButton() {}, syncChatInputHeight() {}, saveAiConversationLocally() {},
      addChatMessage: (_role: string, message: string) => events.push(message),
      showChatThinking: () => events.push("show"), hideChatThinking: () => events.push("hide"),
      addRetryButton: () => events.push("retry"),
      assessImmediateEmergency: async () => false,
      authFetch: async () => fail ? Promise.reject(new Error("Network")) : ({ ok: true, json: async () => ({ success: true, message: "Answer" }) }),
      handleAiResponse: (data: { message: string }) => { events.push("hide"); events.push(data.message); },
      setTimeout: () => 0,
      Event: class {},
      API_BASE: "/api",
      console: { error() {} }
    });
    vm.runInContext(`${sendChatCode}; globalThis.sendChatMessage = sendChatMessage`, ctx);
    await ctx.sendChatMessage();
    assert.equal(ctx.aiConversationState.isProcessing, false);
    assert.equal(events.filter(event => event === "show").length, 1);
    assert.ok(events.includes("hide"));
    return events;
  };
  const success = await run(false);
  assert.equal(success.filter(event => event === "Answer").length, 1);
  assert.ok(success.indexOf("hide") < success.indexOf("Answer"));
  const failure = await run(true);
  assert.equal(failure.filter(event => event === "retry").length, 1);
  assert.equal(failure.filter(event => event.includes("trouble right now") || event.includes("Network connection issue")).length, 1);
});
