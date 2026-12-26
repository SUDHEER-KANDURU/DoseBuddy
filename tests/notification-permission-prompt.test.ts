import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const source = await readFile(new URL("../DoseBuddy_frontend/app.js", import.meta.url), "utf8");

function sliceFunction(signature: string): string {
  const start = source.indexOf(signature);
  assert.ok(start >= 0, `missing ${signature}`);
  const open = source.indexOf("{", start);
  let depth = 0;
  for (let i = open; i < source.length; i++) {
    if (source[i] === "{") depth++;
    if (source[i] === "}" && --depth === 0) return source.slice(start, i + 1);
  }
  throw new Error(`unclosed ${signature}`);
}

test("notification opt-in prompt is deduplicated and scheduled only at signed-in entry points", () => {
  assert.equal((source.match(/scheduleNotificationPermissionPrompt\(\);/g) || []).length, 2);
  assert.doesNotMatch(source, /setTimeout\(\(\)\s*=>\s*showNotifPermissionBanner\(\)/);
  assert.match(sliceFunction("function scheduleNotificationPermissionPrompt("), /_notifPermissionPromptTimer !== null/);
});

test("dismissal cooldown is local to the signed-in browser account", () => {
  const values = new Map<string, any>();
  let now = 1_000_000;
  const user: any = { id: 7 };
  const functions = [
    `const NOTIF_PERMISSION_PROMPT_KEY = "dosebuddy_notif_prompt_dismissed";`,
    `const NOTIF_PERMISSION_PROMPT_COOLDOWN_MS = 7 * 24 * 60 * 60_000;`,
    sliceFunction("function notificationPermissionPromptSuppressed("),
    sliceFunction("function suppressNotificationPermissionPrompt(")
  ].join("\n");
  const scoped = new Function("currentUser", "loadFromLS", "saveToLS", "Date", `${functions}; return { suppressed: notificationPermissionPromptSuppressed, suppress: suppressNotificationPermissionPrompt };`);
  const state = scoped(user, (key: string, fallback: any) => values.get(key) ?? fallback, (key: string, value: any) => values.set(key, value), { now: () => now });
  assert.equal(state.suppressed(), false);
  state.suppress();
  assert.equal(state.suppressed(), true);
  const otherAccount = scoped({ id: 8 }, (key: string, fallback: any) => values.get(key) ?? fallback, (key: string, value: any) => values.set(key, value), { now: () => now });
  assert.equal(otherAccount.suppressed(), false);
  now += 7 * 24 * 60 * 60_000 + 1;
  assert.equal(state.suppressed(), false, "a stale dismissal expires so the user can opt in later");
});

test("permission banner is skipped for unsupported browsers, granted permission, or reminders turned off", () => {
  const banner = sliceFunction("function showNotifPermissionBanner(");
  assert.match(banner, /!\("serviceWorker" in navigator\)/);
  assert.match(banner, /!\("PushManager" in window\)/);
  assert.match(banner, /Notification\.permission !== "default"/);
  assert.match(banner, /notificationPermissionPromptSuppressed\(\)/);
  assert.match(banner, /NOTIF_PREFS_KEY/);
});

test("saving preferences does not request permission; manual recovery remains in the settings action", () => {
  const start = source.indexOf('document.getElementById("notif-save-btn")');
  assert.ok(start >= 0);
  const saveHandler = source.slice(start, source.indexOf("// \"Enable Notifications\" button inside the preferences modal", start));
  assert.match(saveHandler, /saveToLS\(NOTIF_PREFS_KEY, prefs\)/);
  assert.doesNotMatch(saveHandler, /enableDoseBuddyPush|requestPermission/);
  assert.match(saveHandler, /suppressNotificationPermissionPrompt\(\)/);
  assert.match(source, /document\.getElementById\("notif-perm-enable-btn"\)[\s\S]*?await enableDoseBuddyPush\(\)/);
});
