import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";

class Element {
  tag: string;
  type = "";
  value = "";
  textContent = "";
  className = "";
  disabled = false;
  children: Element[] = [];
  listeners = new Map<string, Function>();
  constructor(tag: string) { this.tag = tag; }
  appendChild(child: Element) {
    if (this.tag === "select" && !this.children.length) this.value = child.value;
    this.children.push(child);
    return child;
  }
  append(...children: Element[]) { children.forEach(child => this.appendChild(child)); }
  setAttribute() {}
  addEventListener(type: string, listener: Function) { this.listeners.set(type, listener); }
  querySelectorAll(selector: string): Element[] {
    assert.equal(selector, "button, select");
    return this.children.filter(child => child.tag === "button" || child.tag === "select");
  }
}

const source = await readFile(new URL("../DoseBuddy_frontend/app.js", import.meta.url), "utf8");
const start = source.indexOf('if (currentUser.role?.toUpperCase() === "PATIENT" && diff > -MISSED_GRACE_MIN) {');
const last = 'actionWrapper.append(snoozeSelect, actionButton);';
const end = source.indexOf(last, start) + last.length;
assert.ok(start > 0 && end > start);
const menuCode = `${source.slice(start, end)}\n}`;

function renderMenu(diff: number, occurrenceId: number | null, skipAction: () => Promise<boolean> = async () => true) {
  const actionWrapper = new Element("div");
  const calls: string[] = [];
  const context = {
    currentUser: { id: 1, role: "patient" }, diff, MISSED_GRACE_MIN: 60, occurrenceId,
    med: { id: 2, name: "Test medicine" }, todayStr: "2026-12-14", displayTime: "09:00",
    document: { createElement: (tag: string) => new Element(tag) }, actionWrapper,
    statusCell: new Element("td"), snoozeBadge: null,
    lockGroup: () => actionWrapper.querySelectorAll("button, select").forEach(el => { el.disabled = true; }),
    markDoseSkipped: async () => { calls.push("skip"); return skipAction(); },
    snoozeDose: async (_id: number, minutes: number) => { calls.push(`snooze:${minutes}`); return { ok: false }; },
    invalidateDataCache() {}, renderDashboard: async () => {}, console
  };
  runInNewContext(menuCode, context);
  return { actionWrapper, calls };
}

test("eligible dose puts Skip inside the Snooze menu and dispatches only the selected action", async () => {
  const { actionWrapper, calls } = renderMenu(-5, 17);
  const [select, button] = actionWrapper.children;
  assert.equal(actionWrapper.children.length, 2, "no standalone Skip button");
  assert.deepEqual(select.children.map(option => option.value), ["snooze:15", "snooze:30", "snooze:60", "skip"]);
  assert.equal(button.textContent, "Snooze");
  select.value = "skip";
  select.listeners.get("change")!();
  assert.equal(button.textContent, "Skip dose");
  await button.listeners.get("click")!();
  select.value = "snooze:30";
  select.listeners.get("change")!();
  await button.listeners.get("click")!();
  assert.deepEqual(calls, ["skip", "snooze:30"]);
});

test("upcoming dose retains Skip without offering Snooze before its scheduled time", async () => {
  const { actionWrapper, calls } = renderMenu(30, null);
  const [select, button] = actionWrapper.children;
  assert.deepEqual(select.children.map(option => option.value), ["skip"]);
  assert.equal(button.textContent, "Skip dose");
  await button.listeners.get("click")!();
  assert.deepEqual(calls, ["skip"]);
});

test("dose action ignores a second click while the first Skip is in flight", async () => {
  let finish!: (saved: boolean) => void;
  const pending = new Promise<boolean>(resolve => { finish = resolve; });
  const { actionWrapper, calls } = renderMenu(20, null, () => pending);
  const button = actionWrapper.children[1];
  const first = button.listeners.get("click")!();
  const second = button.listeners.get("click")!();
  assert.deepEqual(calls, ["skip"]);
  finish(true);
  await Promise.all([first, second]);
});
