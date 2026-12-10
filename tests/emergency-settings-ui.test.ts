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
  assert.match(html, /id="emergency-setting-caregiver"/);
  assert.match(html, /id="emergency-setting-enabled" type="checkbox"/);
  assert.match(html, /id="emergency-setting-location" type="checkbox"/);
  assert.match(html, /id="emergency-setting-status" role="status" aria-live="polite"/);
  assert.match(app, /window\.confirm\([\s\S]*?Automatically notify this caregiver/);
  assert.match(app, /method: "PUT"[\s\S]*?consentVersion: 1/);
  assert.match(app, /const enabled = document\.getElementById\("emergency-setting-enabled"\)\.checked/);
  assert.match(css, /#emergency-setting-caregiver \{[^}]*min-height: 44px/);
  assert.match(css, /#emergency-setting-save \{[^}]*min-height: 44px/);
});

test("emergency panel shows provider outcome, retry, and emergency-services guidance", async () => {
  const [html, app] = await Promise.all([
    readFile(new URL("../DoseBuddy_frontend/index.html", import.meta.url), "utf8"),
    readFile(new URL("../DoseBuddy_frontend/app.js", import.meta.url), "utf8")
  ]);
  assert.match(html, /id="ai-emergency-retry"[^>]*hidden/);
  assert.match(app, /showEmergencyAssistance\(data\.emergencyAlert\)/);
  assert.match(app, /status === "PROVIDER_ACCEPTED"/);
  assert.match(app, /device display is not confirmed/i);
  assert.match(app, /\/emergency\/retry/);
  assert.match(html, /contact local emergency services now/);
});
