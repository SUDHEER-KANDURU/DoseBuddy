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
  assert.equal(await h.mark(), null);
  assert.equal(h.getPosts(), 1);
  assert.equal(h.button.disabled, true);
  assert.equal(h.button.textContent, "Status unknown");
  assert.match(h.toasts[0], /Could not confirm/);
});

test("a server error with an unconfirmed receipt keeps the dose action locked", async () => {
  const h = harness(async () => ({ ok: false, status: 503, text: async () => "{}" }),
    async () => ({ ok: true, json: async () => ({ status: "PENDING" }) }));
  assert.equal(await h.mark(), null);
  assert.equal(h.getPosts(), 1);
  assert.equal(h.button.disabled, true);
  assert.match(h.toasts[0], /Could not confirm/);
});

function skipHarness(post: () => Promise<any>, receipt: () => Promise<any>) {
  const skipStart = source.indexOf("async function markDoseSkipped(");
  const skipEnd = source.indexOf("async function snoozeDose(", skipStart);
  const toasts: string[] = [];
  const notifications: string[] = [];
  const button = { textContent: "Skip", disabled: false };
  let posts = 0;
  const context: any = {
    API_BASE: "/api", URLSearchParams, logs: [], console: { warn() {}, error() {} },
    invalidateDataCache() {}, renderDashboard: async () => {},
    addNotification: (_type: string, _title: string, _body: string, key: string) => notifications.push(key),
    showToast: (message: string) => toasts.push(message),
    authFetch: (url: string) => url.startsWith('/api/logs/slot-status') ? receipt() : (posts++, post())
  };
  runInNewContext(`${source.slice(skipStart, skipEnd)} globalThis.skip = markDoseSkipped;`, context);
  return { skip: () => context.skip(1, 7, '2026-12-14', '09:00', 'Test', button, 42),
    button, toasts, notifications, posts: () => posts };
}

test('a lost Skip response reconciles the committed slot without repeating the write', async () => {
  const h = skipHarness(async () => { throw new Error('timeout'); },
    async () => ({ ok: true, json: async () => ({ status: 'SKIPPED' }) }));
  assert.equal(await h.skip(), true);
  assert.equal(h.posts(), 1);
  assert.equal(h.button.textContent, 'Skipped');
  assert.equal(h.toasts.length, 0);
  assert.deepEqual(h.notifications, ['skipped:7:2026-12-14:09:00']);
});

test('an unverifiable Skip outcome stays locked until the dose status is refreshed', async () => {
  const h = skipHarness(async () => { throw new Error('timeout'); }, async () => { throw new Error('offline'); });
  assert.equal(await h.skip(), null);
  assert.equal(h.posts(), 1);
  assert.equal(h.button.disabled, true);
  assert.equal(h.button.textContent, 'Status unknown');
  assert.match(h.toasts[0], /Could not confirm/);
});
