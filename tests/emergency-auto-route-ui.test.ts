import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";

const app = await readFile(new URL("../DoseBuddy_frontend/app.js", import.meta.url), "utf8");
const send = app.slice(app.indexOf("async function sendChatMessage("), app.indexOf("function handleAiResponse("));

test("an assessed emergency opens existing Help immediately without calling AI or placing a call", async () => {
  for (const alreadyOpen of [false, true]) {
    const input = { value: "I cannot breathe", dispatchEvent() {} };
    const modal = { hidden: !alreadyOpen };
    const messages: string[] = [];
    let opened = 0;
    const ctx = vm.createContext({
      currentUser: { id: 1, role: "PATIENT" }, aiConversationGeneration: 0,
      aiConversationState: { isProcessing: false, history: [], conversationId: "chat-1", state: {} },
      document: { getElementById: (id: string) => id === "ai-chat-input" ? input : id === "emergency-help" ? modal : { querySelector: () => null } },
      assessImmediateEmergency: async () => true,
      openEmergencyHelp: async (_id: unknown, startAlert: boolean) => { assert.equal(startAlert, true); opened++; },
      authFetch: () => { throw new Error("ordinary AI request must not delay emergency help"); },
      addChatMessage: (role: string, body: string) => messages.push(`${role}:${body}`),
      updateSendButton() {}, syncChatInputHeight() {}, saveAiConversationLocally() {}, showChatThinking() {}, hideChatThinking() {},
      setTimeout() {}, Event: class {}
    });
    vm.runInContext(`${send}; globalThis.send = sendChatMessage`, ctx);
    await (ctx as any).send();
    assert.equal(opened, alreadyOpen ? 0 : 1);
    assert.match(messages.at(-1) || "", /Call emergency services now/);
    assert.equal((ctx as any).aiConversationState.isProcessing, false);
  }
});

test("patient alert reaches the caregiver request without waiting for geolocation", async () => {
  const start = app.indexOf("async function startEmergencyAlert()");
  const end = app.indexOf("async function emergencyApi(", start);
  assert.ok(start > 0 && end > start);
  const calls: string[] = [];
  const ctx = vm.createContext({
    activeEmergencyId: null, emergencyStartPromise: null, emergencyPendingPosition: null,
    emergencyRequestId: null, emergencyLastLocation: null,
    crypto: { randomUUID: () => "00000000-0000-4000-8000-000000000001" },
    acquireEmergencyLocation: () => new Promise(() => {}),
    emergencyStatus() {},
    emergencyApi: async (path: string, method?: string) => {
      calls.push(`${method || "GET"} ${path}`);
      return { eventId: "00000000-0000-4000-8000-000000000001", caregivers: 1 };
    },
    refreshEmergencyEvent: async () => { calls.push("refresh"); },
    sendEmergencyLocation: async () => { calls.push("location"); }
  });
  vm.runInContext(`${app.slice(start, end)}; globalThis.start = startEmergencyAlert`, ctx);
  await (ctx as any).start();
  assert.deepEqual(calls, ["POST events", "refresh"]);
});
