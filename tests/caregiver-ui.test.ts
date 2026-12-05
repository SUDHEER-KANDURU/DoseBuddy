import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const html = await readFile(new URL("../DoseBuddy_frontend/index.html", import.meta.url), "utf8");
const app = await readFile(new URL("../DoseBuddy_frontend/app.js", import.meta.url), "utf8");
const css = await readFile(new URL("../DoseBuddy_frontend/responsive.css", import.meta.url), "utf8");
const caregiverSupport = await readFile(new URL("../cloudflare-worker/caregiver-support.ts", import.meta.url), "utf8");

test("caregiver UI exposes labeled permission controls, live status, revocation, and patient-approved updates", () => {
  assert.match(html, /id="caregiver-view"/);
  assert.match(html, /id="caregiver-status"[^>]*aria-live="polite"/);
  assert.match(html, /value="viewMedicationSchedule"/);
  assert.match(html, /value="viewAdherenceHistory"/);
  assert.match(html, /value="missedDoseAlerts"/);
  assert.match(html, /value="patientApprovedChatAlerts"/);
  assert.match(app, /Revoke access/);
  assert.match(caregiverSupport, /Patient-reported information:/);
  assert.match(app, /caregiver\/chat-alerts/);
});

test("hospital UI requests location only from the explicit user action and has a manual search fallback", () => {
  assert.match(html, /id="hospital-search-btn"/);
  assert.match(html, /id="hospital-nearby-btn"/);
  assert.match(app, /hospital-nearby-btn[\s\S]*?getCurrentPosition/);
  assert.match(app, /hospital-search-btn[\s\S]*?sendCaregiverHospitalSearch\(\{ query:/);
});

test("caregiver controls retain mobile tap target sizing and wrap narrow content", () => {
  assert.match(css, /min-height:\s*44px/);
  assert.match(css, /@media\s*\(max-width:\s*640px\)/);
  assert.match(css, /overflow-wrap:\s*anywhere/);
});
