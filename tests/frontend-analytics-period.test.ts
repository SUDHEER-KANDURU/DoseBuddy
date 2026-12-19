import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const app = readFileSync(new URL("../DoseBuddy_frontend/app.js", import.meta.url), "utf8");
const begin = app.indexOf("function adashRenderDonut(");
const end = app.indexOf("// ── 4. BMI Trend", begin);
assert.ok(begin >= 0 && end > begin);

test("consumption chart and total use the same selected-range outcomes", () => {
  const labels = new Map<string, number>();
  const charts: any[] = [];
  class FakeChart {
    data: any;
    constructor(_ctx: unknown, config: any) { this.data = config.data; charts.push(this); }
    destroy() {}
    static getChart() { return null; }
  }
  const context: any = {
    document: { getElementById: () => ({}), body: { classList: { contains: () => false } } },
    Chart: FakeChart,
    setText: (id: string, value: number) => labels.set(id, value),
  };
  runInNewContext(`let adashDonutChart = null; ${app.slice(begin, end)} globalThis.render = adashRenderDonut;`, context);

  context.render({ takenDoses: 3, missedDoses: 9, skipped: 3, pendingDoses: 0 });
  assert.deepEqual(Array.from(charts.at(-1).data.datasets[0].data), [3, 9, 3, 0]);
  assert.equal(labels.get("rpt-total-doses"), 15);
  assert.equal(labels.get("adash-dl-skipped"), 3);

  context.render({ takenDoses: 10, missedDoses: 23, skipped: 3, pendingDoses: 0 });
  assert.deepEqual(Array.from(charts.at(-1).data.datasets[0].data), [10, 23, 3, 0]);
  assert.equal(labels.get("rpt-total-doses"), 36);
});
