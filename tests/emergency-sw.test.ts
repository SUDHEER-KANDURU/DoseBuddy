import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";

const source = await readFile(new URL("../DoseBuddy_frontend/sw.js", import.meta.url), "utf8");

test("emergency push notifies only same-origin app windows and still shows a notification", async () => {
  const handlers = new Map<string, (event: any) => void>();
  const sameOrigin: any[] = [], otherOrigin: any[] = [], notifications: any[] = [];
  const self = {
    location: { origin: "https://dosebuddy.example" },
    addEventListener: (name: string, handler: (event: any) => void) => handlers.set(name, handler),
    clients: { matchAll: async () => [
      { url: "https://dosebuddy.example/dashboard", postMessage: (message: any) => sameOrigin.push(message) },
      { url: "https://other.example/", postMessage: (message: any) => otherOrigin.push(message) }
    ] },
    registration: { showNotification: async (title: string, options: any) => notifications.push({ title, options }) }
  };
  vm.runInNewContext(source, { self, URL, Map, Date, Promise, console });
  const waiting: Promise<unknown>[] = [];
  const eventId = "00000000-0000-4000-8000-000000000001";
  handlers.get("push")?.({
    data: { json: () => ({ title: "Possible emergency", data: { eventType: "caregiver-possible-emergency", eventId } }) },
    waitUntil: (promise: Promise<unknown>) => waiting.push(promise)
  });
  await Promise.all(waiting);
  assert.deepEqual(sameOrigin.map(item => ({ ...item })), [{ type: "dosebuddy-emergency", eventId }]);
  assert.equal(otherOrigin.length, 0);
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].title, "Possible emergency");
});
