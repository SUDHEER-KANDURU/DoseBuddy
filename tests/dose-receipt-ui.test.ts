import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";

const source = await readFile(new URL("../DoseBuddy_frontend/app.js", import.meta.url), "utf8");
const start = source.indexOf("async function markDoseTaken(");
const end = source.indexOf("async function markDoseSkipped(", start);
assert.ok(start > 0 && end > start);

function harness(post: () => Promise<any>, receipt: () => Promise<any>) {
  let posts = 0;
  const toasts: string[] = [];
  const notifications: string[] = [];
  const button = { textContent: "Mark taken", disabled: false, className: "" };
  const context: any = {
    API_BASE: "/api", URLSearchParams, console: { warn() {}, error() {} },
    stopReminderAudio() {}, invalidateDataCache() {}, addNotification: (_type: string, _title: string, _body: string, key: string) => notifications.push(key),
    showToast: (message: string) => toasts.push(message), renderDashboard: async () => {},
    authFetch: (url: string) => url.startsWith("/api/logs/slot-status") ? receipt() : (posts++, post())
  };
  runInNewContext(`${source.slice(start, end)}; globalThis.mark = markDoseTaken;`, context);
  return { mark: () => context.mark(1, 7, "2026-12-14", "09:00", "Test", button, 42), button, toasts, notifications, getPosts: () => posts };
}

test("lost mark response reads the committed receipt and reports success without retrying", async () => {
  const h = harness(async () => { throw new Error("timeout"); }, async () => ({ ok: true, json: async () => ({ status: "TAKEN" }) }));
  assert.equal(await h.mark(), true);
  assert.equal(h.getPosts(), 1);
  assert.equal(h.button.textContent, "Taken");
  assert.equal(h.toasts.length, 0);
  assert.deepEqual(h.notifications, ["taken:7:2026-12-14:09:00"]);
});

test("a concurrent 409 with a committed TAKEN slot is reconciled as success", async () => {
  const h = harness(async () => ({ ok: false, status: 409, text: async () => "{}" }),
    async () => ({ ok: true, json: async () => ({ status: "TAKEN" }) }));
  assert.equal(await h.mark(), true);
  assert.equal(h.getPosts(), 1);
  assert.equal(h.toasts.length, 0);
  assert.deepEqual(h.notifications, ["taken:7:2026-12-14:09:00"]);
});

test("unverifiable outcome never sends a blind second write", async () => {
  const h = harness(async () => { throw new Error("timeout"); }, async () => { throw new Error("offline"); });
  assert.equal(await h.mark(), false);
  assert.equal(h.getPosts(), 1);
  assert.match(h.toasts[0], /Could not confirm/);
});
