import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const source = readFileSync(new URL("../DoseBuddy_frontend/app.js", import.meta.url), "utf8");
const html = readFileSync(new URL("../DoseBuddy_frontend/index.html", import.meta.url), "utf8");
const css = readFileSync(new URL("../DoseBuddy_frontend/style.css", import.meta.url), "utf8");
const responsiveCss = readFileSync(new URL("../DoseBuddy_frontend/responsive.css", import.meta.url), "utf8");

function section(start: string, end: string): string {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from + start.length);
  assert.ok(from >= 0 && to > from, `missing source section ${start}`);
  return source.slice(from, to);
}

class FakeClassList {
  values = new Set<string>();
  add(name: string) { this.values.add(name); }
  remove(name: string) { this.values.delete(name); }
  contains(name: string) { return this.values.has(name); }
  toggle(name: string, enabled?: boolean) {
    const next = enabled ?? !this.contains(name);
    if (next) this.add(name); else this.remove(name);
    return next;
  }
}

function element(id: string) {
  const attrs = new Map<string, string>();
  return {
    id, classList: new FakeClassList(), dataset: {} as Record<string, string>,
    attributes: attrs, isConnected: true, inert: false, focused: false,
    listeners: new Map<string, (event: any) => void>(),
    setAttribute(name: string, value: string) { attrs.set(name, value); },
    getAttribute(name: string) { return attrs.get(name); },
    addEventListener(name: string, callback: (event: any) => void) { this.listeners.set(name, callback); },
    focus() { this.focused = true; },
    querySelector(_selector: string): any { return null; },
    contains(target: unknown) { return target === this; },
  };
}

test("modal lifecycle traps focus, restores opener, and preserves a nested dialog", () => {
  const opener = element("opener");
  const outer = element("outer");
  const inner = element("inner");
  const outerButton = element("outer-button");
  const innerButton = element("inner-button");
  outer.querySelector = () => outerButton;
  inner.querySelector = () => innerButton;
  const backdrop = element("modal-backdrop");
  const elements = new Map([[outer.id, outer], [inner.id, inner], [backdrop.id, backdrop]]);
  let traps = 0, cleanups = 0, restore = 0;
  const document = {
    body: { style: { overflow: "" } },
    getElementById: (id: string) => elements.get(id),
    querySelectorAll: () => [outer, inner].filter(m => m.classList.contains("modal-open")),
    querySelector: () => [outer, inner].find(m => m.classList.contains("modal-open")) ?? null,
  };
  const context: any = { document, setTimeout: (fn: () => void) => fn(),
    storeFocusBeforeModal: () => {}, restoreFocusAfterModal: () => { restore++; opener.focus(); },
    createFocusTrap: () => { traps++; return () => { cleanups++; }; }, };
  runInNewContext(`let _activeFocusTrap = null; ${section("function openModal(id)", "const QUICK_SYMPTOM_MODAL_ID")} globalThis.ui = {openModal, closeModal, closeAllModals};`, context);
  context.ui.openModal("outer");
  assert.equal(outer.getAttribute("aria-hidden"), "false");
  assert.equal(outerButton.focused, true);
  assert.equal(document.body.style.overflow, "hidden");
  context.ui.openModal("inner");
  assert.equal(innerButton.focused, true);
  context.ui.closeModal("inner");
  assert.equal(inner.getAttribute("aria-hidden"), "true");
  assert.equal(outer.classList.contains("modal-open"), true);
  assert.equal(restore, 0);
  context.ui.closeModal("outer");
  assert.equal(restore, 1);
  assert.equal(opener.focused, true);
  assert.equal(backdrop.classList.contains("backdrop-visible"), false);
  assert.equal(traps, cleanups);
});

test("destructive dialog is not dismissed by a generic backdrop close", () => {
  const modal = element("modal-delete-conversation");
  modal.classList.add("modal-open");
  const backdrop = element("modal-backdrop");
  backdrop.classList.add("backdrop-visible");
  const context: any = { document: {
    body: { style: { overflow: "hidden" } },
    getElementById: (id: string) => id === modal.id ? modal : backdrop,
    querySelectorAll: () => [modal], querySelector: () => modal,
  }, setTimeout: (fn: () => void) => fn(), storeFocusBeforeModal() {}, restoreFocusAfterModal() {}, createFocusTrap: () => () => {} };
  runInNewContext(`let _activeFocusTrap = null; ${section("function openModal(id)", "const QUICK_SYMPTOM_MODAL_ID")} globalThis.closeAllModals = closeAllModals;`, context);
  context.closeAllModals();
  assert.equal(modal.classList.contains("modal-open"), true);
  assert.equal(backdrop.classList.contains("backdrop-visible"), true);
});

test("profile menu Escape closes consistently and the menu reopens", () => {
  const avatar = element("nav-user-avatar");
  const menu = element("profile-dropdown");
  const first = element("first-menu-item");
  menu.querySelector = () => first;
  const documentListeners = new Map<string, (event: any) => void>();
  const context: any = { document: {
    getElementById: (id: string) => id === avatar.id ? avatar : id === menu.id ? menu : null,
    querySelectorAll: () => [],
    addEventListener: (name: string, fn: (event: any) => void) => documentListeners.set(name, fn),
  }, setTimeout: (fn: () => void) => fn(), openModal() {}, closeModal() {}, closeAllModals() {} };
  runInNewContext(`${section("function setupProfileDropdown()", "async function doLogoutAction")} globalThis.setup = setupProfileDropdown;`, context);
  context.setup();
  avatar.listeners.get("click")!({ stopPropagation() {} });
  assert.equal(menu.classList.contains("pd-open"), true);
  assert.equal(menu.inert, false);
  assert.equal(menu.getAttribute("aria-hidden"), "false");
  assert.equal(avatar.getAttribute("aria-expanded"), "true");
  documentListeners.get("keydown")!({ key: "Escape" });
  assert.equal(menu.classList.contains("pd-open"), false);
  assert.equal(menu.inert, true);
  assert.equal(menu.getAttribute("aria-hidden"), "true");
  assert.equal(avatar.getAttribute("aria-expanded"), "false");
  assert.equal(avatar.focused, true);
  avatar.listeners.get("click")!({ stopPropagation() {} });
  assert.equal(menu.classList.contains("pd-open"), true);
});

test("closed profile menu is absent from keyboard and accessibility navigation", () => {
  assert.match(html, /<button[^>]+id="nav-user-avatar"[^>]+aria-label="Profile menu"[^>]+aria-expanded="false"/);
  assert.match(html, /id="profile-dropdown"[^>]+aria-hidden="true" inert/);
  assert.match(css, /\.profile-dropdown\s*\{[^}]*visibility:\s*hidden/s);
  assert.match(css, /\.profile-dropdown\.pd-open\s*\{[^}]*visibility:\s*visible/s);
  assert.match(source, /if \(typeof Chart === "undefined"\) return;/);
});

test("navigation controls retain 44px targets and prompts yield to overlays", () => {
  assert.match(css, /\.user-avatar-btn\s*\{[^}]*width:\s*44px;\s*height:\s*44px/s);
  assert.match(css, /#notification-bell\s*\{[^}]*width:\s*44px;[^}]*height:\s*44px/s);
  assert.match(responsiveCss, /\.user-avatar-btn\s*\{\s*width:\s*44px;\s*height:\s*44px;/);
  assert.match(css, /body:has\(\.sidebar\.open\) #notif-permission-banner/);
  assert.match(css, /body:has\(\.modal\.modal-open\) #notif-permission-banner/);
  assert.match(css, /#notif-permission-banner \.notif-banner-allow\s*\{[^}]*min-height:\s*44px;[^}]*border-radius:\s*999px/s);
});

test("closing the narrow sidebar moves focus before hiding it", () => {
  const menu = element("user-menu");
  const overlay = element("menu-overlay");
  const hamburger = element("hamburger-btn");
  const link = element("sidebar-link");
  menu.contains = target => target === link;
  const context: any = {
    document: { activeElement: link, getElementById: (id: string) => ({ "user-menu": menu, "menu-overlay": overlay, "hamburger-btn": hamburger })[id] },
    window: { matchMedia: () => ({ matches: true }) }, updateUserMenuInfo() {},
  };
  runInNewContext(`let userMenuOpen = false; ${section("function openUserMenu()", "function updateUserMenuInfo()")}
    globalThis.ui = { openUserMenu, closeUserMenu };`, context);
  context.ui.openUserMenu();
  context.ui.closeUserMenu();
  assert.equal(hamburger.focused, true);
  assert.equal(menu.getAttribute("aria-hidden"), "true");
  assert.equal(menu.inert, true);
  context.window.matchMedia = () => ({ matches: false });
  context.ui.closeUserMenu();
  assert.equal(menu.getAttribute("aria-hidden"), "false", "desktop sidebar remains accessible");
});

test("historical missed doses remain visible without inflating the unread bell", async () => {
  const panel = element("notification-panel");
  const context: any = {
    currentUser: { id: 1 }, API_BASE: "/api", notifStore: [],
    authFetch: async (url: string) => url.endsWith("/in-app")
      ? ({ ok: true, json: async () => [] })
      : ({ ok: true, json: async () => [
      { id: 1, pushOutcome: "HISTORICAL", title: "Old missed dose", readAt: null, createdAt: "2026-01-01T00:00:00Z" },
      { id: 2, pushOutcome: "SENT", title: "Recent missed dose", readAt: null, createdAt: "2026-01-02T00:00:00Z" },
    ] }),
    document: { getElementById: () => panel },
    saveNotifStore() {}, refreshNotifBadge() {}, renderNotificationPanel() {},
  };
  runInNewContext(`let _notifSyncEpoch = 0; ${section("function notificationSignature(", "/** Load this user's notifications")}
    ${section("async function syncMissedNotificationHistory()", "async function showMissedInApp(")}
    globalThis.sync = syncMissedNotificationHistory;`, context);
  assert.equal(await context.sync(), true);
  assert.equal(context.notifStore.length, 2);
  assert.equal(context.notifStore.find((item: any) => item.serverId === 1).unread, false);
  assert.equal(context.notifStore.find((item: any) => item.serverId === 2).unread, true);
});

test("account notification sync deduplicates local events and respects read and dismissed state across devices", async () => {
  const serverRows = [
    { id: 7, eventKey: "REMINDER:1:2:3:2026-12-14:09:00", type: "reminder", title: "Due", body: "Dose", readAt: "2026-12-14T09:01:00Z", createdAt: "2026-12-14T09:00:00Z", dismissedAt: null },
    { id: 8, eventKey: "reminder:dismissed", type: "reminder", title: "Old", body: "Dose", readAt: null, createdAt: "2026-12-13T09:00:00Z", dismissedAt: "2026-12-14T10:00:00Z" }
  ];
  const syncCode = section("async function syncMissedNotificationHistory()", "async function showMissedInApp(");
  const device = (stored: any[]) => {
    const context: any = {
      currentUser: { id: 1 }, API_BASE: "/api", notifStore: stored,
      authFetch: async (url: string) => ({ ok: true, json: async () => url.endsWith("/in-app") ? serverRows : [] }),
      document: { getElementById: () => null }, saveNotifStore() {}, refreshNotifBadge() {}, renderNotificationPanel() {}
    };
    runInNewContext(`let _notifSyncEpoch = 0; ${section("function notificationSignature(", "/** Load this user's notifications")} ${syncCode} globalThis.sync = syncMissedNotificationHistory;`, context);
    return context;
  };
  const first = device([{ id: "local-REMINDER:1:2:3:2026-12-14:09:00", eventKey: serverRows[0].eventKey, unread: true },
    { id: "local-reminder:dismissed", eventKey: serverRows[1].eventKey, unread: true }]);
  await first.sync();
  await first.sync();
  assert.equal(first.notifStore.length, 1);
  assert.equal(first.notifStore[0].unread, false);
  const second = device([]);
  await second.sync();
  assert.equal(second.notifStore.length, 1);
  assert.equal(second.notifStore[0].eventKey, serverRows[0].eventKey);
});

test("logging in repeatedly reconciles legacy local missed copies with the saved account event", async () => {
  const body = "You missed Test — 1 tablet, scheduled for 09:00 on 2026-12-14.";
  const oldCopies = [1, 2].map(id => ({ id: `local-${id}`, type: "missed", title: "Medicine Missed", desc: body, unread: true, ts: Date.parse("2026-12-14T09:00:00Z") }));
  const serverRow = { id: 9, eventId: "MISSED:1:2:1:2026-12-14:09:00", type: "missed", title: "Medicine Missed", body,
    readAt: "2026-12-14T10:00:00Z", createdAt: "2026-12-14T09:00:00Z", pushOutcome: "SENT" };
  const context: any = {
    currentUser: { id: 1 }, API_BASE: "/api", notifStore: oldCopies,
    authFetch: async (url: string) => ({ ok: true, json: async () => url.endsWith("/missed") ? [serverRow] : [] }),
    document: { getElementById: () => null }, saveNotifStore() {}, refreshNotifBadge() {}, renderNotificationPanel() {}
  };
  runInNewContext(`let _notifSyncEpoch = 0; ${section("function notificationSignature(", "/** Load this user's notifications")}
    ${section("async function syncMissedNotificationHistory()", "async function showMissedInApp(")}
    globalThis.sync = syncMissedNotificationHistory;`, context);
  await context.sync();
  await context.sync();
  assert.equal(context.notifStore.length, 1);
  assert.equal(context.notifStore[0].source, "missed");
  assert.equal(context.notifStore[0].unread, false);
  context.notifStore = oldCopies;
  context.authFetch = async (url: string) => ({ ok: true, json: async () => url.endsWith("/missed")
    ? [{ ...serverRow, dismissedAt: "2026-12-14T11:00:00Z" }] : [] });
  await context.sync();
  assert.equal(context.notifStore.length, 0, "a dismissed server event must not return from a device's old cache");
});

test("a locally read alert saves its read state when the account record becomes available", async () => {
  const eventKey = "REMINDER:1:2:1:2026-12-14:09:00";
  let readAt: string | null = null;
  let readWrites = 0;
  let failNextRead = true;
  const context: any = {
    currentUser: { id: 1 }, API_BASE: "/api",
    notifStore: [{ id: `local-${eventKey}`, eventKey, type: "reminder", title: "Due", desc: "Dose", unread: false, readPending: true,
      ts: Date.parse("2026-12-14T09:00:00Z") }],
    authFetch: async (url: string) => {
      if (url.endsWith("/read")) {
        readWrites++;
        if (failNextRead) { failNextRead = false; return { ok: false }; }
        readAt = "2026-12-14T10:00:00Z";
        return { ok: true };
      }
      return { ok: true, json: async () => url.endsWith("/in-app")
        ? [{ id: 7, eventKey, type: "reminder", title: "Due", body: "Dose", readAt,
          createdAt: "2026-12-14T09:00:00Z", dismissedAt: null }] : [] };
    },
    document: { getElementById: () => null }, saveNotifStore() {}, refreshNotifBadge() {}, renderNotificationPanel() {}
  };
  runInNewContext(`let _notifSyncEpoch = 0; ${section("function notificationSignature(", "/** Load this user's notifications")}
    ${section("async function syncMissedNotificationHistory()", "async function showMissedInApp(")}
    globalThis.sync = syncMissedNotificationHistory;`, context);
  await context.sync();
  assert.equal(context.notifStore[0].unread, false);
  assert.equal(context.notifStore[0].readPending, true);
  await context.sync();
  await context.sync();
  assert.equal(readWrites, 2);
  assert.equal(context.notifStore.length, 1);
  assert.equal(context.notifStore[0].unread, false);
  assert.equal(context.notifStore[0].readPending, undefined);
});

test("an old notification sync cannot overwrite read state after signing in again to the same account", async () => {
  let finishOld!: (value: unknown) => void;
  let reads = 0;
  const stored = [{ id: "in-app-server-7", serverId: 7, eventKey: "dose:7", source: "in-app",
    type: "reminder", title: "Due", desc: "Dose", unread: false, ts: 1 }];
  const context: any = {
    currentUser: { id: 1 }, API_BASE: "/api", notifStore: [],
    localStorage: { getItem: () => JSON.stringify(stored) },
    authFetch: (url: string) => {
      if (url.endsWith("/missed")) return Promise.resolve({ ok: true, json: async () => [] });
      reads++;
      if (reads === 1) return new Promise(resolve => { finishOld = resolve; });
      return Promise.resolve({ ok: true, json: async () => [] });
    },
    document: { getElementById: () => null }, saveNotifStore() {}, refreshNotifBadge() {}, renderNotificationPanel() {}
  };
  runInNewContext(`let _notifSyncEpoch = 0; function _notifStoreKey(id) { return String(id); }
    ${section("function notificationSignature(", "/** Load this user's notifications")}
    ${section("function loadNotifStore(", "/** Persist the current notifStore")}
    ${section("async function syncMissedNotificationHistory()", "async function showMissedInApp(")}
    globalThis.sync = syncMissedNotificationHistory; globalThis.reload = loadNotifStore;`, context);
  const oldSync = context.sync();
  context.reload(1);
  finishOld({ ok: true, json: async () => [{ id: 7, eventKey: "dose:7", type: "reminder",
    title: "Due", body: "Dose", readAt: null, createdAt: "2026-12-14T09:00:00Z" }] });
  assert.equal(await oldSync, false);
  assert.equal(context.notifStore.length, 1);
  assert.equal(context.notifStore[0].unread, false);
});

test("an old clear request cannot dismiss notifications after a same-account re-login", async () => {
  let finishPending!: () => void;
  let writes = 0;
  const context: any = {
    currentUser: { id: 1 }, notifStore: [{ id: 'new-alert', unread: true }],
    API_BASE: '/api', _pendingNotifWrites: new Set([new Promise<void>(resolve => { finishPending = resolve; })]),
    authFetch: async () => { writes++; return { ok: true }; },
    refreshNotifBadge() {}, renderNotificationPanel() {}, localStorage: { removeItem() {} }
  };
  runInNewContext(`let _jsonSessionEpoch = 0; let _notifSyncEpoch = 0;
    ${section("async function clearNotifStore(", "const NOTIF_ICONS")}
    globalThis.clear = clearNotifStore; globalThis.nextSession = () => { _jsonSessionEpoch++; };`, context);
  const clearing = context.clear(1);
  context.nextSession();
  finishPending();
  assert.equal(await clearing, false);
  assert.equal(writes, 0);
  assert.equal(context.notifStore.length, 1);
});

test("Mark all as read does not claim success when account storage is unavailable", async () => {
  const markAll = element("notif-mark-all-btn");
  const clear = element("notif-clear-btn");
  const toasts: string[] = [];
  const from = source.indexOf('document.addEventListener("DOMContentLoaded", () => {', source.indexOf("function addNotification("));
  const to = source.indexOf("const ONBOARDING_KEY", from);
  assert.ok(from > 0 && to > from);
  const context: any = {
    currentUser: { id: 1 }, API_BASE: "/api", notifStore: [{ id: "local-1", type: "reminder", unread: true }],
    document: { addEventListener: (_name: string, fn: Function) => fn(), getElementById: (id: string) => id === markAll.id ? markAll : clear },
    authFetch: async (url: string) => ({ ok: !url.includes("/in-app/"), status: 503 }),
    showToast: (message: string) => toasts.push(message), saveNotifStore() {}, renderNotificationPanel() {}, refreshNotifBadge() {}
  };
  runInNewContext(`const _pendingNotifWrites = new Set(); let _jsonSessionEpoch = 0; ${source.slice(from, to)}`, context);
  await markAll.listeners.get("click")!({});
  assert.equal(context.notifStore[0].unread, true);
  assert.match(toasts[0], /Could not mark/);
});

test("notification panel closes from bell or Escape with matching accessibility state", () => {
  const bell = element("notification-bell");
  const panel = element("notification-panel");
  const listeners = new Map<string, (event: any) => void>();
  let renders = 0;
  let historyReads = 0;
  const context: any = { document: {
    getElementById: (id: string) => id === bell.id ? bell : id === panel.id ? panel : null,
    addEventListener: (name: string, fn: (event: any) => void) => listeners.set(name, fn),
    querySelector: () => null,
  }, renderNotificationPanel: () => { renders++; }, syncMissedNotificationHistory: async () => { historyReads++; } };
  runInNewContext(`${section("function setupNotificationsUI()", "// Section config for Medicine Assistant")} globalThis.setup = setupNotificationsUI;`, context);
  context.setup();
  bell.listeners.get("click")!({ stopPropagation() {} });
  assert.equal(panel.classList.contains("notif-panel-open"), true);
  assert.equal(panel.inert, false);
  assert.equal(panel.getAttribute("aria-hidden"), "false");
  assert.equal(bell.getAttribute("aria-expanded"), "true");
  assert.equal(renders, 1);
  assert.equal(historyReads, 1, "opening the panel fetches history without invoking a push sender");
  listeners.get("keydown")!({ key: "Escape" });
  assert.equal(panel.classList.contains("notif-panel-open"), false);
  assert.equal(panel.inert, true);
  assert.equal(panel.getAttribute("aria-hidden"), "true");
  assert.equal(bell.getAttribute("aria-expanded"), "false");
  assert.equal(bell.focused, true);
  bell.listeners.get("click")!({ stopPropagation() {} });
  assert.equal(panel.classList.contains("notif-panel-open"), true);
  bell.listeners.get("click")!({ stopPropagation() {} });
  assert.equal(panel.classList.contains("notif-panel-open"), false);
});

test("theme update tolerates unavailable Chart CDN and recolors existing charts", () => {
  const chartCode = section("function updateChartColors(isDark)", "function updateThemeButtons()");
  const withoutChart: any = {};
  runInNewContext(`${chartCode} globalThis.update = updateChartColors;`, withoutChart);
  assert.doesNotThrow(() => withoutChart.update(true));

  const chart = { data: { datasets: [{ label: "Taken", backgroundColor: "", borderColor: "" }] },
    options: { scales: { x: { grid: { color: "" }, ticks: { color: "" } } }, plugins: { legend: { labels: { color: "" } } } },
    update: (_mode: string) => {} };
  const withChart: any = { Chart: { instances: { 1: chart } } };
  runInNewContext(`let missedMiniChart = null; ${chartCode} globalThis.update = updateChartColors;`, withChart);
  withChart.update(true);
  assert.equal(chart.options.scales.x.ticks.color, "#b3b3b3");
  assert.equal(chart.data.datasets[0].borderColor, "#e8e8e8");
  withChart.update(false);
  assert.equal(chart.options.scales.x.ticks.color, "#6b6259");
});
