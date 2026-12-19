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
    authFetch: async () => ({ ok: true, json: async () => [
      { id: 1, pushOutcome: "HISTORICAL", title: "Old missed dose", readAt: null, createdAt: "2026-01-01T00:00:00Z" },
      { id: 2, pushOutcome: "SENT", title: "Recent missed dose", readAt: null, createdAt: "2026-01-02T00:00:00Z" },
    ] }),
    document: { getElementById: () => panel },
    saveNotifStore() {}, refreshNotifBadge() {}, renderNotificationPanel() {},
  };
  runInNewContext(`${section("async function syncMissedNotificationHistory()", "async function showMissedInApp(")}
    globalThis.sync = syncMissedNotificationHistory;`, context);
  assert.equal(await context.sync(), true);
  assert.equal(context.notifStore.length, 2);
  assert.equal(context.notifStore.find((item: any) => item.serverId === 1).unread, false);
  assert.equal(context.notifStore.find((item: any) => item.serverId === 2).unread, true);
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
