import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import english from "../DoseBuddy_frontend/locales/en.json" with { type: "json" };

const translate = (key: string, params: Record<string, unknown> = {}) => {
  const value = key.split('.').reduce((part: any, name) => part?.[name], english as any);
  assert.equal(typeof value, 'string', `known translation key ${key}`);
  return value.replace(/\{(\w+)\}/g, (_: string, name: string) => String(params[name] ?? ''));
};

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
const start = source.indexOf('if (currentUser.role?.toUpperCase() === "PATIENT" && diff <= 30 && Date.now() < doseDeadlineMs(todayStr, displayTime, doseLog?.snooze_until)) {');
const last = 'actionWrapper.appendChild(snoozeSelect);';
const end = source.indexOf(last, start) + last.length;
assert.ok(start > 0 && end > start);
const menuCode = `${source.slice(start, end)}\n}`;
const statusStart = source.indexOf('if (doseStatus === "TAKEN") {', source.indexOf('const statusSpan = document.createElement("span");'));
const statusEnd = source.indexOf('statusCell.appendChild(statusSpan);', statusStart);
assert.ok(statusStart > 0 && statusEnd > statusStart);
const statusCode = source.slice(statusStart, statusEnd);

test("an early Snooze window still labels the dose Upcoming until its scheduled time", () => {
  for (const [diff, expected] of [[30, "Upcoming"], [16, "Upcoming"], [0, "Due now"], [-29, "Due now"], [-31, "Overdue"]] as const) {
    const statusSpan = { textContent: "", dataset: {} as Record<string, string>, classList: { add() {} } };
    runInNewContext(statusCode, { doseStatus: "PENDING", diff, statusSpan, translate });
    assert.equal(statusSpan.textContent, expected, `status at ${diff} minutes before scheduled time`);
  }
});

function renderMenu(diff: number, occurrenceId: number | null, skipAction: () => Promise<boolean> = async () => true) {
  const actionWrapper = new Element("div");
  const calls: string[] = [];
  const context = {
    currentUser: { id: 1, role: "patient" }, diff, MISSED_GRACE_MIN: 60, occurrenceId,
    doseDeadlineMs: () => Number.POSITIVE_INFINITY, doseLog: null,
    med: { id: 2, name: "Test medicine" }, todayStr: "2026-12-14", displayTime: "09:00",
    document: { createElement: (tag: string) => new Element(tag) }, actionWrapper,
    statusCell: new Element("td"), snoozeBadge: null,
    lockGroup: () => actionWrapper.querySelectorAll("button, select").forEach(el => { el.disabled = true; }),
    markDoseSkipped: async () => { calls.push("skip"); return skipAction(); },
    API_BASE: "/api", URLSearchParams,
    authFetch: async () => { calls.push("prepare"); return { ok: true, json: async () => ({ occurrenceId: 18 }) }; },
    showToast() {},
    snoozeDose: async (_id: number, minutes: number) => { calls.push(`snooze:${minutes}`); return { ok: false }; },
    invalidateDataCache() {}, renderDashboard: async () => {}, translate, console
  };
  runInNewContext(menuCode, context);
  return { actionWrapper, calls };
}

test("eligible dose puts Skip inside the Snooze menu and dispatches only the selected action", async () => {
  const { actionWrapper, calls } = renderMenu(-5, 17);
  const [select] = actionWrapper.children;
  assert.equal(actionWrapper.children.length, 1, "one dropdown and no standalone Skip button");
  assert.deepEqual(select.children.map(option => option.value), ["", "snooze:10", "snooze:20", "snooze:30", "snooze:60", "skip"]);
  assert.equal(select.children[0].textContent, "Snooze");
  select.value = "skip";
  await select.listeners.get("change")!();
  select.value = "snooze:30";
  await select.listeners.get("change")!();
  assert.deepEqual(calls, ["skip", "snooze:30"]);
  assert.equal(select.value, "", "a completed choice resets the dropdown");
});

test("Snooze and Skip appear at 30 minutes before due, but not earlier", () => {
  const eligible = renderMenu(30, 17);
  assert.deepEqual(eligible.actionWrapper.children[0].children.map(option => option.value), ["", "snooze:10", "snooze:20", "snooze:30", "snooze:60", "skip"]);
  assert.equal(renderMenu(31, 17).actionWrapper.children.length, 0);
});

test("missing occurrence prepares Snooze only when selected, without slowing the dashboard read", async () => {
  const { actionWrapper, calls } = renderMenu(20, null);
  const [select] = actionWrapper.children;
  assert.deepEqual(select.children.map(option => option.value), ["", "snooze:10", "snooze:20", "snooze:30", "snooze:60", "skip"]);
  assert.equal(select.children[0].textContent, "Snooze");
  select.value = "skip";
  await select.listeners.get("change")!();
  select.value = "snooze:10";
  await select.listeners.get("change")!();
  assert.deepEqual(calls, ["skip", "prepare", "snooze:10"]);
});

test("dose action ignores a second click while the first Skip is in flight", async () => {
  let finish!: (saved: boolean) => void;
  const pending = new Promise<boolean>(resolve => { finish = resolve; });
  const { actionWrapper, calls } = renderMenu(20, null, () => pending);
  const select = actionWrapper.children[0];
  select.value = "skip";
  const first = select.listeners.get("change")!();
  const second = select.listeners.get("change")!();
  assert.deepEqual(calls, ["skip"]);
  finish(true);
  await Promise.all([first, second]);
});
