import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { detectEmergencyRisk } from "../cloudflare-worker/emergency-risk.ts";

const frontend = new URL("../DoseBuddy_frontend/", import.meta.url);

test("reported urgent symptoms produce a structured signal; ordinary and negated mentions do not", () => {
  assert.deepEqual(detectEmergencyRisk("I have chest pain and trouble breathing"), { level: "POSSIBLE_EMERGENCY", source: "RULES" });
  assert.equal(detectEmergencyRisk("I have a mild headache for two days"), null);
  assert.equal(detectEmergencyRisk("I do not have chest pain"), null);
  assert.equal(detectEmergencyRisk("What are the signs of chest pain?"), null);
  assert.equal(detectEmergencyRisk("Imagine someone with chest pain"), null);
});

test("emergency UI requires an explicit caregiver and consent, and never claims device display", async () => {
  const [html, app] = await Promise.all([
    readFile(new URL("index.html", frontend), "utf8"),
    readFile(new URL("app.js", frontend), "utf8")
  ]);
  assert.match(html, /id="ai-emergency-panel"[^>]*hidden/);
  assert.match(html, /id="ai-emergency-consent"[^>]*type="checkbox"/);
  assert.match(app, /data\.riskSignal\?\.level === "POSSIBLE_EMERGENCY"/);
  assert.match(app, /!relationshipId \|\| !consent/);
  assert.match(app, /EMERGENCY_CAREGIVER_MESSAGE = "I may need urgent help\. Please contact me\."/);
  assert.match(app, /provider accepted[\s\S]*Device display is not confirmed/);
  assert.match(app, /if \(emergencyAlertSending \|\| emergencyAlertAccepted\) return/);
  assert.match(app, /region\.value === "IN"[\s\S]*call\.href = "tel:112"/);
  assert.match(app, /function startNewConversation\(\)[\s\S]*?emergencyPanel\.hidden = true/);
});
