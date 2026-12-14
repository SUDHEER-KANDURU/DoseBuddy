import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const html = readFileSync(new URL("../DoseBuddy_frontend/index.html", import.meta.url), "utf8");
const css = readFileSync(new URL("../DoseBuddy_frontend/style.css", import.meta.url), "utf8");
const app = readFileSync(new URL("../DoseBuddy_frontend/app.js", import.meta.url), "utf8");

test("refill dock sits between greeting and existing dose summary without an inventory section", () => {
  const greeting = html.indexOf('class="greeting-row"');
  const dock = html.indexOf('id="refill-dock"');
  const stats = html.indexOf('class="stats-row"');
  assert.ok(greeting >= 0 && greeting < dock && dock < stats);
  assert.match(html, /id="refill-dock"[^>]*hidden[^>]*aria-live="polite"/);
  assert.doesNotMatch(html, /id="(?:inventory|medicine-inventory)-view"/);
});

test("stock form is optional and the dock has persistent close and details actions", () => {
  assert.match(html, /id="med-stock-enabled"/);
  assert.match(html, /id="med-stock-fields"[^>]*hidden/);
  assert.match(html, /id="stock-modal"[^>]*aria-modal="true"/);
  assert.match(app, /\/refill-reminders\/\$\{dismiss\.dataset\.refillDismiss\}\/dismiss/);
  assert.match(app, /data-refill-view/);
  assert.match(css, /\.refill-dock\[hidden\]/);
  assert.match(css, /@media \(max-width:640px\)/);
  assert.match(css, /min-height:44px/);
});

test("prescription review exposes dates and quantities without a 30-day default", () => {
  assert.match(app, /prx-start-\$\{item\.id\}/);
  assert.match(app, /prx-end-\$\{item\.id\}/);
  assert.match(app, /prx-total-\$\{item\.id\}/);
  assert.match(app, /durationDays: m\.durationDays \?\? null/);
  assert.doesNotMatch(app, /durationDays \|\| 30/);
});
