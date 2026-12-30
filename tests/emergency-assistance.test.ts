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
  assert.equal(detectEmergencyRisk("I am bleeding heavily" )?.level, "POSSIBLE_EMERGENCY");
  assert.equal(detectEmergencyRisk("My mother is unresponsive")?.level, "POSSIBLE_EMERGENCY");
});

test("emergency UI opens from persistent controls without a caregiver selector", async () => {
  const [html, app] = await Promise.all([
    readFile(new URL("index.html", frontend), "utf8"),
    readFile(new URL("app.js", frontend), "utf8")
  ]);
  assert.match(html, /class="sidebar-link emergency-help-trigger" data-emergency-open/);
  assert.match(html, /class="emergency-mobile-trigger emergency-help-trigger" data-emergency-open/);
  assert.match(html, /id="emergency-help"[^>]*role="dialog"/);
  assert.match(html, /id="emergency-alert-caregivers"/);
  assert.doesNotMatch(html, /id="ai-emergency-caregiver-select"/);
  assert.match(app, /data\.riskSignal\?\.level === "POSSIBLE_EMERGENCY"/);
  assert.match(app, /openEmergencyHelp\(\)/);
  assert.match(app, /emergencyRequestId \|\|= crypto\.randomUUID\(\)/);
  assert.match(app, /event\.target\.value === "IN"/);
  assert.match(html, /id="emergency-call-ambulance"/);
});
