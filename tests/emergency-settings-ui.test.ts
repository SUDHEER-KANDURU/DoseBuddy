import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

test("emergency setup stores location consent outside the emergency dialog", async () => {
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
  assert.doesNotMatch(html.slice(html.indexOf('id="emergency-help"')), /id="emergency-setting-location"/);
  assert.match(html, /id="emergency-stop-sharing"/);
  assert.match(app, /availableEmergencyLocation\(message\)/);
  assert.match(app, /shareLocation, confirmed: enabled \|\| shareLocation, consentVersion: 1/);
});

test("emergency dialog keeps calling available without exposing provider details", async () => {
  const [html, app] = await Promise.all([
    readFile(new URL("../DoseBuddy_frontend/index.html", import.meta.url), "utf8"),
    readFile(new URL("../DoseBuddy_frontend/app.js", import.meta.url), "utf8")
  ]);
  assert.match(html, /id="emergency-call-services"/);
  assert.match(html, /id="emergency-alert-status"/);
  assert.match(app, /showEmergencyAssistance\(data\.emergencyAlert\)/);
  assert.doesNotMatch(html.slice(html.indexOf('id="emergency-help"')), /Push provider accepted|email provider accepted|Add a location description|Retry location/);
  assert.match(html, /data-chat-open/);
  assert.match(app, /We are trying to notify your linked caregivers/);
  assert.match(html, /Contact emergency services immediately/);
});
