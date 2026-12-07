import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const html = await readFile(new URL("../DoseBuddy_frontend/index.html", import.meta.url), "utf8");
const app = await readFile(new URL("../DoseBuddy_frontend/app.js", import.meta.url), "utf8");
const css = await readFile(new URL("../DoseBuddy_frontend/responsive.css", import.meta.url), "utf8");
const caregiverSupport = await readFile(new URL("../cloudflare-worker/caregiver-support.ts", import.meta.url), "utf8");

test("caregiver UI exposes labeled permission controls, live status, revocation, and patient-approved updates", () => {
  assert.match(html, /id="profile-family-access"[\s\S]*?Caregiver &amp; Family/);
  assert.match(html, /id="modal-profile"[\s\S]*?id="caregiver-invite-form"[\s\S]*?id="caregiver-account-panel"/);
  assert.doesNotMatch(html, /data-view="caregiver-view"/);
  assert.match(html, /id="caregiver-status"[^>]*aria-live="polite"/);
  assert.match(html, /value="viewMedicationSchedule"/);
  assert.match(html, /value="viewAdherenceHistory"/);
  assert.match(html, /value="missedDoseAlerts"/);
  assert.match(html, /value="patientApprovedChatAlerts"/);
  assert.match(app, /Revoke access/);
  assert.match(app, /profile-family-access[\s\S]*?loadCaregiverSupport\(\)/);
  assert.match(caregiverSupport, /Patient-reported information:/);
  assert.match(app, /caregiver\/chat-alerts/);
});

test("hospital UI requests location only from the explicit user action and has a manual search fallback", () => {
  assert.match(html, /data-view="resources-view"[\s\S]*?Nearby Hospitals/);
  assert.match(html, /id="resources-view"[\s\S]*?id="hospital-search-btn"/);
  assert.match(html, /id="hospital-search-btn"/);
  assert.match(html, /id="hospital-nearby-btn"/);
  assert.match(app, /hospital-nearby-btn[\s\S]*?getCurrentPosition/);
  assert.match(app, /hospital-search-btn[\s\S]*?sendCaregiverHospitalSearch\(\{ query:/);
  assert.match(app, /hospital-map/);
  assert.match(app, /Show on map/);
  assert.match(app, /openstreetmap\.org\/export\/embed\.html/);
  assert.match(html, /OpenStreetMap|map data/i);
});

test("caregiver controls stay hidden until backend data loads and explain a missing migration", () => {
  assert.match(app, /patientPanel\.hidden = true;[\s\S]*?caregiverPanel\.hidden = true;/);
  assert.match(app, /not activated on this server yet[\s\S]*?database migration must be applied/i);
  assert.match(app, /patientPanel\.hidden = currentUser\.role !== "PATIENT";[\s\S]*?caregiverPanel\.hidden = currentUser\.role !== "CAREGIVER";/);
});

test("caregiver controls retain mobile tap target sizing and wrap narrow content", () => {
  assert.match(css, /min-height:\s*44px/);
  assert.match(css, /@media\s*\(max-width:\s*640px\)/);
  assert.match(css, /overflow-wrap:\s*anywhere/);
  assert.match(css, /caregiver-permission-grid\s*\{[^}]*grid-template-columns:\s*repeat\(2/);
  assert.match(css, /caregiver-form input\[type="checkbox"\][^}]*width:\s*22px/);
  assert.match(css, /caregiver-form fieldset label[^}]*min-height:\s*48px/);
  assert.match(css, /#modal-profile \.modal-box\s*\{[^}]*max-width:\s*min\(820px/);
  assert.match(css, /caregiver-form > input[^}]*background:\s*var\(--bg\)[^}]*color:\s*var\(--text-primary\)/);
});
