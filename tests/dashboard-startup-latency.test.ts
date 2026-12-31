import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";

const source = await readFile(new URL("../DoseBuddy_frontend/app.js", import.meta.url), "utf8");
const start = source.indexOf("async function activateDashboardAfterTimeZoneSync(");
const end = source.indexOf("async function setupGoogleSignIn(", start);
assert.ok(start > 0 && end > start);

test("dashboard starts before slow time-zone and profile requests finish", async () => {
  let releaseZone!: () => void;
  const zone = new Promise<void>(resolve => { releaseZone = resolve; });
  const calls: string[] = [];
  const context: any = {
    currentUser: { id: 1, timeZone: "UTC" }, languageSavePending: false, LS_CURRENT_USER_KEY: "user",
    switchView: async () => { calls.push("dashboard"); },
    syncBrowserTimeZone: async () => { calls.push("zone-start"); await zone; },
    fetchFullProfile: async () => { calls.push("profile-start"); return { name: "Test", timeZone: "UTC" }; },
    renderDashboard: async () => { calls.push("rerender"); },
    saveToLS() {}, updateUserMenuInfo() {}, updateProfileDropdown() {}, setLanguage: async () => {}, initialLanguage: () => 'en'
  };
  runInNewContext(`${source.slice(start, end)} globalThis.activate = activateDashboardAfterTimeZoneSync;`, context);
  const activation = context.activate(1);
  assert.deepEqual(calls, ["dashboard", "zone-start", "profile-start"]);
  releaseZone();
  await activation;
  assert.equal(calls.includes("rerender"), false);
});
