import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const app = readFileSync(new URL("../DoseBuddy_frontend/app.js", import.meta.url), "utf8");
const css = readFileSync(new URL("../DoseBuddy_frontend/style.css", import.meta.url), "utf8");
const responsive = readFileSync(new URL("../DoseBuddy_frontend/responsive.css", import.meta.url), "utf8");
const start = app.indexOf("const ONBOARDING_KEY =");
const end = app.indexOf('document.addEventListener("DOMContentLoaded",', start);
assert.ok(start >= 0 && end > start);

function fakeElement(rect = { top: 80, left: 20, width: 120, height: 42 }) {
  const classes = new Set<string>();
  return {
    style: { display: "none", cssText: "", top: "", left: "", right: "", bottom: "", transform: "" },
    classList: {
      add: (name: string) => classes.add(name),
      remove: (name: string) => classes.delete(name),
      toggle: (name: string, on: boolean) => on ? classes.add(name) : classes.delete(name),
      contains: (name: string) => classes.has(name),
    },
    textContent: "", offsetWidth: 240, offsetHeight: 120, focused: false,
    focus() { this.focused = true; },
    getBoundingClientRect: () => ({ ...rect, right: rect.left + rect.width, bottom: rect.top + rect.height }),
    scrollIntoView() {},
  };
}

test("tour opens collapsed navigation and spotlights each described control", () => {
  const overlay = fakeElement();
  const tooltip = fakeElement();
  const spotlight = fakeElement();
  const elements = new Map([
    ["onboarding-overlay", overlay], ["onboarding-tooltip", tooltip], ["onboarding-spotlight", spotlight],
    ["ob-title", fakeElement()], ["ob-desc", fakeElement()], ["ob-step-indicator", fakeElement()], ["ob-next-btn", fakeElement()],
  ]);
  const sidebar = fakeElement({ top: 0, left: 0, width: 240, height: 700 });
  const dashboard = fakeElement({ top: 96, left: 16, width: 208, height: 44 });
  const addMedicine = fakeElement({ top: 150, left: 16, width: 208, height: 44 });
  const bell = fakeElement({ top: 12, left: 320, width: 44, height: 44 });
  const avatar = fakeElement({ top: 12, left: 370, width: 44, height: 44 });
  const darkMode = fakeElement({ top: 620, left: 16, width: 208, height: 44 });
  const targets: Record<string, any> = {
    "#user-menu": sidebar,
    ".sidebar-nav .nav-btn[data-view='dashboard-view']": dashboard,
    "[data-view='add-medicine-view']": addMedicine,
    "#notification-bell": bell,
    "#nav-user-avatar": avatar,
    "#menu-theme-toggle": darkMode,
  };
  let opens = 0, closes = 0;
  const context: any = {
    document: { getElementById: (id: string) => elements.get(id), querySelector: (selector: string) => targets[selector] },
    window: { innerWidth: 390, innerHeight: 700, matchMedia: () => ({ matches: true }) },
    localStorage: { getItem: () => null, setItem() {} },
    requestAnimationFrame: (callback: () => void) => { callback(); return 1; },
    cancelAnimationFrame() {}, setTimeout() {},
  };
  runInNewContext(`let userMenuOpen = false;
    function openUserMenu() { userMenuOpen = true; globalThis.opens++; }
    function closeUserMenu() { userMenuOpen = false; globalThis.closes++; }
    ${app.slice(start, end)}
    globalThis.tour = { showOnboardingStep, finishOnboarding };`, Object.assign(context, { opens, closes }));

  context.tour.showOnboardingStep(1);
  assert.equal(context.opens, 1);
  assert.match(spotlight.style.cssText, /top:90px;left:10px;width:220px;height:56px/);
  assert.equal(overlay.classList.contains("ob-centered"), false);
  context.tour.showOnboardingStep(2);
  assert.match(spotlight.style.cssText, /top:144px/);
  context.tour.showOnboardingStep(3);
  assert.equal(context.closes, 1);
  context.tour.showOnboardingStep(5);
  assert.equal(context.opens, 2);
  assert.match(spotlight.style.cssText, /top:614px/);
  context.tour.finishOnboarding();
  assert.equal(context.closes, 2);
});

test("narrow layouts retain the spotlight and position the tooltip in code", () => {
  assert.match(css, /\.onboarding-overlay\.ob-centered\s*\{\s*background:/);
  assert.doesNotMatch(css, /\.onboarding-spotlight\s*\{\s*display:\s*none\s*!important/);
  assert.doesNotMatch(responsive, /\.onboarding-spotlight\s*\{\s*display:\s*none\s*!important/);
  assert.doesNotMatch(responsive, /\.onboarding-tooltip\s*\{[^}]*top:\s*50%\s*!important/s);
});

test("automatic tour waits while a settings dialog is open", () => {
  const begin = app.indexOf("function startOnboarding()");
  const finish = app.indexOf("function showOnboardingStep(", begin);
  assert.ok(begin >= 0 && finish > begin);
  let dialogOpen = true;
  let opened = 0;
  const startTour = new Function("localStorage", "document", "showOnboardingStep", "ONBOARDING_KEY",
    `let obStep = -1; ${app.slice(begin, finish)}; return startOnboarding;`)(
      { getItem: () => null },
      { querySelector: () => dialogOpen ? {} : null },
      () => { opened++; },
      "dosebuddy_onboarding_done"
    );
  startTour();
  assert.equal(opened, 0);
  dialogOpen = false;
  startTour();
  assert.equal(opened, 1);
});
