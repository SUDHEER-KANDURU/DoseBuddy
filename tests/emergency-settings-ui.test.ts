import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

test("profile exposes separate, explicit emergency consent and revocation controls", async () => {
  const [html, app, css] = await Promise.all([
    readFile(new URL("../DoseBuddy_frontend/index.html", import.meta.url), "utf8"),
    readFile(new URL("../DoseBuddy_frontend/app.js", import.meta.url), "utf8"),
    readFile(new URL("../DoseBuddy_frontend/responsive.css", import.meta.url), "utf8")
  ]);
  assert.match(html, /id="profile-emergency-access"/);
  assert.doesNotMatch(html, /id="emergency-setting-caregiver"/);
  assert.match(html, /id="emergency-setting-enabled" type="checkbox"/);
  assert.match(html, /id="emergency-setting-location" type="checkbox"/);
  assert.match(html, /id="emergency-setting-status" role="status" aria-live="polite"/);
  assert.match(app, /Automatically notify all approved caregivers/);
  assert.match(app, /method: "PUT"[\s\S]*?consentVersion: 1/);
  assert.match(app, /const enabled = document\.getElementById\("emergency-setting-enabled"\)\.checked/);
  assert.match(css, /#emergency-setting-save \{[^}]*min-height: 44px/);
});

test("emergency dialog keeps calling available while alert providers are uncertain", async () => {
  const [html, app] = await Promise.all([
    readFile(new URL("../DoseBuddy_frontend/index.html", import.meta.url), "utf8"),
    readFile(new URL("../DoseBuddy_frontend/app.js", import.meta.url), "utf8")
  ]);
  assert.match(html, /id="emergency-call-services"/);
  assert.match(html, /id="emergency-alert-status"/);
  assert.match(app, /showEmergencyAssistance\(data\.emergencyAlert\)/);
  assert.match(app, /Delivery and reading are not confirmed/);
  assert.match(html, /Contact emergency services immediately/);
});
