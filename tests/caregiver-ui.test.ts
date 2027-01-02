import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import { buildPatientApprovedUpdatePayload } from "../cloudflare-worker/caregiver-support.ts";

const html = await readFile(new URL("../DoseBuddy_frontend/index.html", import.meta.url), "utf8");
const app = await readFile(new URL("../DoseBuddy_frontend/app.js", import.meta.url), "utf8");
const locationSearch = await readFile(new URL("../DoseBuddy_frontend/location-search.js", import.meta.url), "utf8");
const css = await readFile(new URL("../DoseBuddy_frontend/responsive.css", import.meta.url), "utf8");
const style = await readFile(new URL("../DoseBuddy_frontend/style.css", import.meta.url), "utf8");
const caregiverSupport = await readFile(new URL("../cloudflare-worker/caregiver-support.ts", import.meta.url), "utf8");

test("caregiver UI exposes labeled permission controls, live status, revocation, and patient-approved updates", () => {
  assert.match(html, /id="profile-family-access"[\s\S]*?Caregiver &amp; Family/);
  assert.match(html, /id="profile-family-access" open/);
  const careModal = html.split('id="modal-care-safety"')[1]?.split('id="modal-notif"')[0] ?? "";
  const profileModal = html.split('id="modal-profile"')[1]?.split('id="modal-care-safety"')[0] ?? "";
  assert.match(careModal, /id="caregiver-invite-form"[\s\S]*?id="caregiver-account-panel"/);
  assert.doesNotMatch(profileModal, /id="caregiver-invite-form"/);
  assert.match(html, /id="pd-care-safety-btn"/);
  assert.doesNotMatch(html, /data-view="caregiver-view"/);
  assert.match(html, /id="caregiver-status"[^>]*aria-live="polite"/);
  assert.match(html, /value="viewMedicationSchedule"/);
  assert.match(html, /value="viewAdherenceHistory"/);
  assert.match(html, /value="missedDoseAlerts"/);
  assert.match(html, /value="patientApprovedChatAlerts"/);
  assert.match(app, /Revoke access/);
  assert.match(app, /profile-family-access[\s\S]*?loadCaregiverSupport\(\)/);
  assert.match(caregiverSupport, /serverText\("caregiverNotifications\.updateBody"/);
  assert.equal(buildPatientApprovedUpdatePayload("Test update", 1, "test", "en").body,
    "Patient-reported information: Test update");
  assert.match(app, /caregiver\/chat-alerts/);
  assert.match(app, /familyAccess\.open = true[\s\S]*?prefillPendingCaregiverEmail\(\)[\s\S]*?loadCaregiverSupport\(\)/);
});

test("patient update automatically reaches every approved update recipient", async () => {
  assert.doesNotMatch(html, /id="caregiver-update-recipient"/);
  const start = app.indexOf('document.getElementById("caregiver-send-update")?.addEventListener("click", async () => {');
  const end = app.indexOf("    let selectedHospitalPlace", start);
  assert.ok(start > 0 && end > start);
  let click!: () => Promise<void>;
  const sent: number[] = [];
  const message = { value: "I need help" }, status = { textContent: "" }, button = { disabled: false, addEventListener(_type: string, listener: () => Promise<void>) { click = listener; } };
  const elements: Record<string, any> = { "caregiver-update-message": message, "caregiver-status": status, "caregiver-send-update": button };
  const context = { document: { getElementById: (id: string) => elements[id] }, caregiverUpdateRecipientIds: [4, 5],
    API_BASE: "/api", crypto: { randomUUID: () => "request-id" },
    authFetch: async (_url: string, options: any) => { sent.push(JSON.parse(options.body).relationshipId); return { ok: true, json: async () => ({}) }; } };
  runInNewContext(app.slice(start, end), context);
  await click();
  assert.deepEqual(sent.sort(), [4, 5]);
  assert.equal(message.value, "");
  assert.match(status.textContent, /2 of 2/);
});

test("profile menu opens distinct personal, security, notification, and care settings", () => {
  const profile = html.split('id="modal-profile"')[1]?.split('id="modal-care-safety"')[0] ?? "";
  const care = html.split('id="modal-care-safety"')[1]?.split('id="modal-notif"')[0] ?? "";
  const privacy = html.split('id="modal-privacy"')[1]?.split('id="modal-logout"')[0] ?? "";
  assert.match(profile, /id="ps-emergency"/);
  assert.doesNotMatch(profile, /id="profile-email-verification"|id="profile-google-access"|id="profile-emergency-access"/);
  assert.match(care, /id="profile-family-access"[\s\S]*id="profile-emergency-access"/);
  assert.match(privacy, /id="security-password-form"[\s\S]*id="profile-email-verification"[\s\S]*id="profile-google-access"/);
  assert.match(app, /pd-care-safety-btn[\s\S]*?openCareSafetyModal\(\)/);
  assert.match(style, /#google-link-password[^}]*background:\s*var\(--surface\)[^}]*color:\s*var\(--text-primary\)/);
});

test("patient caregiver email collected at signup is prefilled without sending an invitation", () => {
  assert.doesNotMatch(html, /id="su-patient-email"/);
  assert.match(html, /id="su-caregiver-email-group"/);
  assert.match(html, /<input type="email" id="su-caregiver-email"/);
  assert.match(html, /We’ll prefill this in Care &amp; Safety[\s\S]*?choose permissions and confirm consent/);
  assert.match(app, /role === "PATIENT"[\s\S]*?su-caregiver-email[\s\S]*?handleSignupApi\(body, signupError, caregiverEmail\)/);
  assert.match(app, /rememberPendingCaregiverEmail\(body\.email, body\.role === "PATIENT" \? caregiverEmail : ""\)/);
  assert.match(app, /PENDING_CAREGIVER_EMAIL_KEY\s*=\s*"dosebuddy\.pendingCaregiverInvite"/);
  assert.match(app, /pending\.patientEmail !== String\(currentUser\.email \|\| ""\)\.trim\(\)\.toLowerCase\(\)/);
  assert.match(app, /clearPendingCaregiverEmail\(currentUser\?\.email, invitedEmail\)/);
  assert.match(app, /consentGiven:\s*document\.getElementById\("caregiver-link-consent"\)\.checked/);
  assert.doesNotMatch(app, /caregiverEmail\s*,\s*role\s*:/);
});

test("signup caregiver email handoff is limited to the matching patient session and clears after invitation", () => {
  const helperStart = app.indexOf('const PENDING_CAREGIVER_EMAIL_KEY = "dosebuddy.pendingCaregiverInvite";');
  const helperEnd = app.indexOf("async function handleSignupApi", helperStart);
  assert.ok(helperStart >= 0 && helperEnd > helperStart, "handoff helpers exist");
  const stored = new Map<string, string>();
  const input = { value: "" };
  const context = {
    sessionStorage: {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => stored.set(key, value),
      removeItem: (key: string) => stored.delete(key)
    },
    document: { getElementById: (id: string) => id === "caregiver-invite-email" ? input : null },
    currentUser: { role: "PATIENT", email: "patient@example.com" }
  };
  runInNewContext(app.slice(helperStart, helperEnd), context);
  runInNewContext('rememberPendingCaregiverEmail("patient@example.com", "family@example.com"); prefillPendingCaregiverEmail();', context);
  assert.equal(input.value, "family@example.com");

  input.value = "manually-entered@example.com";
  runInNewContext("prefillPendingCaregiverEmail()", context);
  assert.equal(input.value, "manually-entered@example.com", "existing user input is not overwritten");

  runInNewContext('clearPendingCaregiverEmail("other@example.com", "family@example.com")', context);
  assert.equal(stored.size, 1, "another account cannot clear this patient's handoff");
  runInNewContext('clearPendingCaregiverEmail("patient@example.com", "family@example.com")', context);
  assert.equal(stored.size, 0, "successful matching invitation clears the temporary handoff");
});

test("hospital UI requests location only from the explicit user action and has a manual search fallback", () => {
  assert.match(html, /data-view="resources-view"[\s\S]*?Nearby Hospitals/);
  assert.match(html, /id="resources-view"[\s\S]*?id="hospital-search-btn"/);
  assert.match(html, /id="hospital-search-btn"/);
  assert.match(html, /id="hospital-nearby-btn"/);
  assert.match(html, /id="hospital-suggestions"[^>]*role="listbox"/);
  assert.match(html, /aria-autocomplete="list"/);
  assert.match(app, /hospital-nearby-btn[\s\S]*?getCurrentPosition/);
  assert.match(app, /hospital-search-btn[^\n]*submitHospitalSearch/);
  assert.match(app, /selected\?\.placeId \? \{ placeId: selected\.placeId \}/);
  assert.match(app, /locations\/suggestions/);
  assert.match(app, /fetchPlaceSuggestions/);
  assert.match(locationSearch, /photon\.komoot\.io\/api/);
  assert.match(locationSearch, /fetchPlaceSuggestions[\s\S]*?normalizePlaceSuggestions/);
  assert.match(app, /setTimeout\(loadSuggestions, 400\)/);
  assert.match(app, /ArrowDown/);
  assert.match(app, /ensureLeaflet\(\)/);
  assert.match(app, /renderHospitalResults\(results, data\.hospitals, data\.searchLocation, leaflet,/);
  assert.match(html, /Search a city, area, or hospital/i);
  assert.match(html, /hospitals, clinics, health posts, and doctors’ offices/i);
  assert.match(app, /Retry hospital search/);
  assert.match(app, /Search this area in Google Maps/);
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
  assert.match(css, /caregiver-form input\[type="checkbox"\][^}]*width:\s*16px/);
  assert.match(css, /#modal-care-safety input\[type="checkbox"\]\s*\{[^}]*appearance:\s*none/);
  assert.match(css, /#modal-care-safety input\[type="checkbox"\]:checked\s*\{[^}]*background-color:\s*#008f89/);
  assert.match(css, /caregiver-form fieldset label[^}]*min-height:\s*48px/);
  assert.match(css, /#modal-care-safety \.modal-box\s*\{[^}]*max-width:\s*min\(820px/);
  assert.match(css, /caregiver-form > input[^}]*background:\s*var\(--bg\)[^}]*color:\s*var\(--text-primary\)/);
});
