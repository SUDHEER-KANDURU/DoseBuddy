import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

async function source(path: string) {
  return readFile(new URL(`../${path}`, import.meta.url), "utf8");
}

test("symptom diary renders stored text safely and provides a UTC fallback for legacy zones", async () => {
  const app = await source("DoseBuddy_frontend/app.js");
  assert.match(app, /title\.textContent=entry\.symptom/);
  assert.match(app, /note\.textContent=entry\.notes\|\|""/);
  assert.match(app, /timeZone:"UTC"\}\)\.format\(instant\)/);
});

test("symptom diary preserves form contents after a failed save", async () => {
  const app = await source("DoseBuddy_frontend/app.js");
  const start = app.indexOf("function setupSymptomDiary()");
  const form = app.slice(start, app.indexOf("async function loadSymptomMedications", start));
  assert.ok(form.indexOf("form.reset()") > form.indexOf("if (!response.ok)"));
  assert.match(form, /catch \(e\) \{ error\.textContent/);
});

test("symptom diary actions meet the 44px touch-target convention", async () => {
  const css = await source("DoseBuddy_frontend/responsive.css");
  assert.match(css, /\.symptom-entry-actions \.text-btn,#symptoms-retry\s*\{[^}]*min-width:44px[^}]*min-height:44px/);
});

test("symptom migration converges with guarded indexes, foreign keys, and constraints", async () => {
  const sql = await source("database-migrations.sql");
  for (const name of ["idx_symptom_user_onset", "fk_symptom_user", "fk_symptom_medication", "chk_symptom_severity", "chk_symptom_duration", "chk_symptom_status"]) {
    assert.match(sql, new RegExp(`symptom_entries[\\s\\S]{0,1600}${name}`), `${name} must be guarded for symptom_entries`);
  }
  assert.match(sql, /FOREIGN KEY \(medication_id\) REFERENCES medications\(id\) ON DELETE SET NULL/);
  assert.match(sql, /FOREIGN KEY \(user_id\) REFERENCES users\(id\) ON DELETE CASCADE/);
  assert.match(sql, /CHECK \(severity BETWEEN 1 AND 10\)/);
  assert.match(sql, /CHECK \(duration_minutes IS NULL OR duration_minutes BETWEEN 1 AND 525600\)/);
  assert.match(sql, /CHECK \(status IN \(''ONGOING'',''RESOLVED''\)\)/);
});
