import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

async function appSource(): Promise<string> {
  return readFile(new URL("../DoseBuddy_frontend/app.js", import.meta.url), "utf8");
}

function sliceFn(source: string, signature: string): string {
  const start = source.indexOf(signature);
  assert.ok(start >= 0, `expected to find ${signature}`);
  const open = source.indexOf("{", start);
  let depth = 0;
  for (let i = open; i < source.length; i++) {
    if (source[i] === "{") depth++;
    else if (source[i] === "}") { depth--; if (depth === 0) return source.slice(start, i + 1); }
  }
  throw new Error(`unbalanced braces for ${signature}`);
}

interface Harness {
  ensurePushSubscription: () => Promise<void>;
  subscribeToPush: () => Promise<any>;
  getFlag: () => boolean;
  posts: Array<{ url: string; body: any }>;
  subscribeCalls: { count: number };
  unsubscribeCalls: { count: number };
  replaceUser: (user: any) => void;
  setPostOk: (value: boolean) => void;
  advance: (ms: number) => void;
}

async function loadSubscription(opts: {
  permission?: string;
  existingSubscription?: boolean;
  subscribeRejects?: boolean;
  postOk?: boolean;
  savedZone?: string;
  mismatchedKey?: boolean;
  now?: number;
} = {}): Promise<Harness> {
  const source = await appSource();
  const subscribeToPush = sliceFn(source, "async function subscribeToPush(");
  const ensurePushSubscription = sliceFn(source, "async function ensurePushSubscription(");

  const posts: Array<{ url: string; body: any }> = [];
  const subscribeCalls = { count: 0 };
  const unsubscribeCalls = { count: 0 };
  let now = opts.now ?? 0;
  let postOk = opts.postOk !== false;
  let currentSub: any = opts.existingSubscription
    ? { options: {applicationServerKey: new Uint8Array(opts.mismatchedKey ? [9] : [1,2,3]).buffer}, toJSON: () => ({ endpoint: "https://push.example/1" }), unsubscribe: async () => { unsubscribeCalls.count++; currentSub = null; return true; } }
    : null;

  const subObj = { toJSON: () => ({ endpoint: "https://push.example/new" }) };
  const pushManager = {
    getSubscription: async () => currentSub,
    subscribe: async () => {
      subscribeCalls.count++;
      if (opts.subscribeRejects) throw Object.assign(new Error("gesture required"), { name: "NotAllowedError" });
      currentSub = subObj;
      return subObj;
    }
  };

  const sandbox: any = {
    navigator: { serviceWorker: { ready: Promise.resolve({ pushManager }) } },
    window: {},
    Notification: { permission: opts.permission ?? "granted" },
    API_BASE: "https://api.example",
    currentUser: { id: 3, timeZone: opts.savedZone },
    Intl: { DateTimeFormat: () => ({ resolvedOptions: () => ({ timeZone: "UTC" }) }) },
    decodeVapidPublicKey: (_k: string) => new Uint8Array([1, 2, 3]),
    authFetch: async (url: string, init?: any) => {
      if (url.includes("/push/vapid-key")) {
        return { ok: true, json: async () => ({ publicKey: "BPUBLICKEY" }) };
      }
      if (url.includes("/push/subscribe")) {
        posts.push({ url, body: JSON.parse(init.body) });
        return !postOk
          ? { ok: false, status: 500, json: async () => ({ message: "fail" }) }
          : { ok: true, json: async () => ({}) };
      }
      throw new Error(`unexpected fetch ${url}`);
    },
    console: { log: () => {} }
  };

  // The functions reference PushManager / serviceWorker / Notification via `in` checks
  // on window/navigator.
  sandbox.window.PushManager = function () {};
  sandbox.window.Notification = sandbox.Notification;

  const factory = new Function(
    "navigator", "window", "Notification", "API_BASE", "currentUser", "Intl", "decodeVapidPublicKey", "authFetch", "console", "Date",
    `let hasActivePushSubscription = false;
     let _pushEnsureUserId = null;
     let _pushEnsureAttemptAt = 0;
     let _pushEnsurePromise = null;
     ${subscribeToPush}\n${ensurePushSubscription}
     return { subscribeToPush, ensurePushSubscription, getFlag: () => hasActivePushSubscription,
       replaceUser: user => { currentUser = user; } };`
  );
  const fns = factory(
    sandbox.navigator, sandbox.window, sandbox.Notification, sandbox.API_BASE, sandbox.currentUser,
    sandbox.Intl, sandbox.decodeVapidPublicKey, sandbox.authFetch, sandbox.console, { now: () => now }
  );
  return { ...fns, posts, subscribeCalls, unsubscribeCalls, setPostOk: (value: boolean) => { postOk = value; }, advance: (ms: number) => { now += ms; } };
}

test("ensurePushSubscription subscribes once and POSTs {subscription, timeZone}", async () => {
  const h = await loadSubscription({ permission: "granted", existingSubscription: false });
  await h.ensurePushSubscription();
  assert.equal(h.posts.length, 1, "one POST to /push/subscribe");
  assert.ok(h.posts[0].url.includes("/push/subscribe"));
  assert.ok(h.posts[0].body.subscription, "body uses the exact `subscription` key");
  assert.equal(h.posts[0].body.timeZone, "UTC");
  assert.equal(h.getFlag(), true, "flag set true after successful subscribe");
  await h.ensurePushSubscription();
  assert.equal(h.posts.length, 1, "dashboard refresh does not repeat registration");
});

test("ensurePushSubscription repairs server registration without replacing the browser subscription", async () => {
  const h = await loadSubscription({ permission: "granted", existingSubscription: true });
  await h.ensurePushSubscription();
  assert.equal(h.posts.length, 1, "existing subscription is re-registered with the authenticated server");
  assert.equal(h.subscribeCalls.count, 0, "no new subscribe() call");
  assert.equal(h.getFlag(), true);
});

test("startup restores granted push without waiting for dashboard data", async () => {
  const source = await appSource();
  const startup = source.slice(source.indexOf('registerServiceWorker();   // register sw.js'), source.indexOf('// ── Proactive token refresh'));
  assert.match(startup, /if \(currentUser\) \{[\s\S]*?ensurePushSubscription\(\);\s*activateDashboardAfterTimeZoneSync/);
  const login = source.slice(source.indexOf('function completeLoginFromResponse(user)'), source.indexOf('async function activateDashboardAfterTimeZoneSync'));
  assert.match(login, /showAppViews\(\);\s*ensurePushSubscription\(\);\s*activateDashboardAfterTimeZoneSync/);
});

test("ensurePushSubscription returns early without permission (no subscribe)", async () => {
  const h = await loadSubscription({ permission: "default", existingSubscription: false });
  await h.ensurePushSubscription();
  assert.equal(h.posts.length, 0);
  assert.equal(h.subscribeCalls.count, 0);
  assert.equal(h.getFlag(), false);
});

test("a gesture-less subscribe() rejection is swallowed (no throw) and flag stays false", async () => {
  const h = await loadSubscription({ permission: "granted", existingSubscription: false, subscribeRejects: true });
  let threw = false;
  try { await h.ensurePushSubscription(); } catch { threw = true; }
  assert.equal(threw, false, "ensurePushSubscription must never throw");
  assert.equal(h.getFlag(), false, "flag stays false so the gesture fallback is surfaced");
  assert.equal(h.posts.length, 0, "no POST when subscribe failed");
});


test("existing subscription registration failure does not claim background push is active", async () => {
  const h = await loadSubscription({existingSubscription: true, postOk: false});
  await h.ensurePushSubscription();
  assert.equal(h.getFlag(), false);
});

test("a transient registration failure is retried after the short recovery window", async () => {
  const h = await loadSubscription({existingSubscription: true, postOk: false});
  await h.ensurePushSubscription();
  assert.equal(h.posts.length, 1);
  h.setPostOk(true);
  await h.ensurePushSubscription();
  assert.equal(h.posts.length, 1, "avoid hammering a failing endpoint during the short backoff");
  h.advance(30_001);
  await h.ensurePushSubscription();
  assert.equal(h.posts.length, 2, "recover without waiting the old five-minute window");
  assert.equal(h.getFlag(), true);
});
test("subscription uses the persisted patient timezone", async () => {
  const h = await loadSubscription({savedZone: "Asia/Kolkata"});
  await h.ensurePushSubscription();
  assert.equal(h.posts[0].body.timeZone, "Asia/Kolkata");
});
test("VAPID mismatch replaces only this device's stale subscription and registers the new one", async () => {
  const h = await loadSubscription({existingSubscription: true, mismatchedKey: true});
  await h.subscribeToPush();
  assert.equal(h.unsubscribeCalls.count, 1);
  assert.equal(h.subscribeCalls.count, 1);
  assert.equal(h.posts.length, 1);
  assert.equal(h.posts[0].body.subscription.endpoint, "https://push.example/new");
});
test("profile refresh during push registration keeps the same account's subscription", async () => {
  const h = await loadSubscription({permission: "granted"});
  const pending = h.subscribeToPush();
  h.replaceUser({id: 3, timeZone: "UTC"});
  await pending;
  assert.equal(h.posts.length, 1);
  assert.equal(h.subscribeCalls.count, 1);
  assert.equal(h.getFlag(), true);
});
test("account switch during push registration cannot attach a subscription to the next account", async () => {
  const h = await loadSubscription({permission: "granted"});
  const pending = h.subscribeToPush();
  h.replaceUser({id: 4, timeZone: "UTC"});
  await assert.rejects(pending, /session changed/);
  assert.equal(h.posts.length, 0);
  assert.equal(h.subscribeCalls.count, 0);
});
test("denied permission never registers a subscription", async () => {
  const h = await loadSubscription({permission: "denied"});
  await h.ensurePushSubscription();
  assert.equal(h.posts.length, 0);
  assert.equal(h.subscribeCalls.count, 0);
});
test("logout revokes this browser before requesting endpoint-scoped server cleanup", async () => {
  const source = sliceFn(await appSource(), "async function disconnectBrowserPush(");
  const calls: string[] = [];
  const disconnect = new Function("navigator", "authFetch", "showToast", "API_BASE", `let hasActivePushSubscription=true; let currentUser={id:3}; let _pushEnsureUserId=3; let _pushEnsureAttemptAt=1; ${source}; return disconnectBrowserPush;`)(
    {serviceWorker: {getRegistration: async () => ({pushManager: {getSubscription: async () => ({endpoint:"https://push.example/test", unsubscribe: async () => {calls.push("local"); return true;}})}})}},
    async (_url: string, init: any) => { assert.deepEqual(JSON.parse(init.body), {endpoint:"https://push.example/test"}); calls.push("server"); return {ok:true}; },
    () => {throw new Error("unexpected warning");}, "https://api.example"
  );
  await disconnect();
  assert.deepEqual(calls, ["local", "server"]);
});

test("logout still revokes the server endpoint when browser unsubscribe fails", async () => {
  const source = sliceFn(await appSource(), "async function disconnectBrowserPush(");
  const calls: string[] = [];
  const disconnect = new Function("navigator", "authFetch", "showToast", "API_BASE", `let hasActivePushSubscription=true; let currentUser={id:3}; let _pushEnsureUserId=3; let _pushEnsureAttemptAt=1; ${source}; return disconnectBrowserPush;`)(
    {serviceWorker: {getRegistration: async () => ({pushManager: {getSubscription: async () => ({endpoint:"https://push.example/test", unsubscribe: async () => {calls.push("local-failed"); return false;}})}})}},
    async (_url: string, init: any) => { assert.deepEqual(JSON.parse(init.body), {endpoint:"https://push.example/test"}); calls.push("server"); return {ok:true}; },
    () => assert.fail("the server revoked this endpoint"), "https://api.example");
  await disconnect();
  assert.deepEqual(calls, ["local-failed", "server"]);
});


test("timezone sync saves the device zone without an extra user action", async () => {
  const fn = sliceFn(await appSource(), "async function syncBrowserTimeZone(");
  const user: any = {id: 3, timeZone: "UTC"};
  const methods: string[] = [];
  const invalidated: string[][] = [];
  const sync = new Function("currentUser", "authFetch", "Intl", "invalidateDataCache", `${fn}; let _timeZoneSyncPromise=null; const LS_CURRENT_USER_KEY="user"; const API_BASE="https://api.example"; const getAccessToken=()=>"test"; const saveToLS=()=>{}; const showToast=()=>{throw new Error("unexpected time-zone warning")}; return syncBrowserTimeZone;`)(user,
    async (_url: string, init: any) => {
      methods.push(init?.method || "GET");
      if (init?.method === "PUT") {
        assert.equal(JSON.parse(init.body).timeZone, "Asia/Kolkata");
        return {ok:true, json:async()=>({timeZone:"Asia/Kolkata"})};
      }
      return {ok:true, json:async()=>({timeZone:"UTC"})};
    },
    {DateTimeFormat: (_locale: string, options: any) => ({resolvedOptions:()=>({timeZone:options?.timeZone || "Asia/Kolkata"})})},
    (...fragments: string[]) => invalidated.push(fragments));
  await sync();
  assert.deepEqual(methods, ["GET", "PUT"]);
  assert.equal(user.timeZone, "Asia/Kolkata");
  assert.equal(invalidated.length, 1);
});

test("timezone startup does not rewrite an already matching device zone", async () => {
  const fn = sliceFn(await appSource(), "async function syncBrowserTimeZone(");
  const user: any = {id: 3, timeZone: "UTC"};
  const methods: string[] = [];
  const sync = new Function("currentUser", "authFetch", "Intl", "invalidateDataCache", `${fn}; let _timeZoneSyncPromise=null; const LS_CURRENT_USER_KEY="user"; const API_BASE="https://api.example"; const getAccessToken=()=>"test"; const saveToLS=()=>{}; const showToast=()=>{throw new Error("unexpected warning")}; return syncBrowserTimeZone;`)(user,
    async (_url: string, init: any) => { methods.push(init?.method || "GET"); return {ok:true, json:async()=>({timeZone:"Asia/Kolkata"})}; },
    {DateTimeFormat: (_locale: string, options: any) => ({resolvedOptions:()=>({timeZone:options?.timeZone || "Asia/Kolkata"})})},
    () => { throw new Error("unexpected cache reset"); });
  await sync();
  assert.deepEqual(methods, ["GET"]);
  assert.equal(user.timeZone, "Asia/Kolkata");
});

test("failed automatic timezone update retains the server zone", async () => {
  const fn = sliceFn(await appSource(), "async function syncBrowserTimeZone(");
  const user: any = {id: 3, timeZone: "Asia/Kolkata"};
  const warnings: string[] = [];
  const sync = new Function("currentUser", "authFetch", "Intl", "showToast", "invalidateDataCache", `${fn}; let _timeZoneSyncPromise=null; const LS_CURRENT_USER_KEY="user"; const API_BASE="https://api.example"; const getAccessToken=()=>"test"; const saveToLS=()=>{}; return syncBrowserTimeZone;`)(user,
    async (_url: string, init: any) => init?.method === "PUT"
      ? {ok:false, status:503, json:async()=>({message:"Temporarily unavailable"})}
      : {ok:true, json:async()=>({timeZone:"UTC"})},
    {DateTimeFormat: (_locale: string, options: any) => ({resolvedOptions:()=>({timeZone:options?.timeZone || "Asia/Kolkata"})})},
    (message: string) => warnings.push(message),
    () => { throw new Error("failed update must not reset the cache"); });
  await sync();
  assert.equal(user.timeZone, "UTC");
  assert.deepEqual(warnings, ["Temporarily unavailable"]);
});

test("dashboard renders before time-zone sync completes", async () => {
  const fn = sliceFn(await appSource(), "async function activateDashboardAfterTimeZoneSync(");
  const events: string[] = [];
  let finishSync!: () => void;
  const sync = new Promise<void>(resolve => { finishSync = resolve; });
  const activate = new Function("currentUser", "syncBrowserTimeZone", "switchView", "waterTracker", "fetchFullProfile", "saveToLS", "updateUserMenuInfo", "updateProfileDropdown", `${fn}; const LS_CURRENT_USER_KEY="user"; return activateDashboardAfterTimeZoneSync;`)(
    {id: 3}, () => sync, async () => { events.push("dashboard"); },
    {load: async () => { throw new Error("dashboard already loads water"); }}, async () => null,
    () => {}, () => {}, () => {});
  const pending = activate(3);
  await Promise.resolve();
  assert.deepEqual(events, ["dashboard"]);
  finishSync();
  await pending;
  assert.deepEqual(events, ["dashboard"]);
});
