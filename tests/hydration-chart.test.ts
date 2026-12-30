import test from "node:test";
import assert from "node:assert/strict";
import { createHydrationChart, hydrationChartModel } from "../DoseBuddy_frontend/water-chart.js";

function element(tagName: string): any {
  return {
    tagName, className: "", textContent: "", children: [] as any[], attributes: {} as Record<string, string>,
    append(...children: any[]) { this.children.push(...children); },
    setAttribute(name: string, value: string) { this.attributes[name] = String(value); }
  };
}

const document = { createElement: element, createElementNS: (_: string, tag: string) => element(tag) };

function descendants(node: any): any[] {
  return [node, ...node.children.flatMap(descendants)];
}

test("hydration chart fills missing days and limits long periods to the latest 14 days", () => {
  const chart = hydrationChartModel([
    { date: "2026-12-01", amountMl: 500 },
    { date: "2026-12-29", amountMl: 1900 }
  ], 1800, "2026-12-01", "2026-12-30");
  assert.equal(chart.days.length, 14);
  assert.equal(chart.days[0].date, "2026-12-17");
  assert.deepEqual(chart.days.slice(-2), [
    { date: "2026-12-29", amountMl: 1900 },
    { date: "2026-12-30", amountMl: 0 }
  ]);
  assert.equal(chart.goalMl, 1800);
  assert.equal(chart.scaleMl, 2000);
});

test("clinician limits render a visible reference line and mark days above the limit", () => {
  const chart = createHydrationChart(document, {
    goalMl: 1800, clinicianLimit: true,
    daily: [{ date: "2026-12-29", amountMl: 1900 }]
  }, "2026-12-28", "2026-12-30");
  const nodes = descendants(chart);
  assert.ok(nodes.some(node => node.attributes.class === "hydration-chart-limit-line"));
  assert.ok(nodes.some(node => node.attributes.class === "hydration-chart-bar over-limit"));
  assert.match(nodes.find(node => node.tagName === "figcaption").textContent, /recorded fluid limit/);
});
