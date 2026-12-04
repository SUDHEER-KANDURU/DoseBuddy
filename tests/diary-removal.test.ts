import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");

test("symptom diary navigation, view, form, and API client are removed", () => {
  const html = read("../DoseBuddy_frontend/index.html");
  const app = read("../DoseBuddy_frontend/app.js");
  const css = read("../DoseBuddy_frontend/responsive.css");

  assert.doesNotMatch(html, /symptoms-view|symptom-form|symptom-name|Symptoms &amp; Side-effect Diary/i);
  assert.doesNotMatch(app, /setupSymptomDiary|loadSymptomEntries|\/symptoms(?:\/|["`])/);
  assert.doesNotMatch(css, /\.symptoms-layout|\.symptom-entry/);
  assert.match(app, /SYMPTOM_CHECK/); // The separate AI symptom checker remains available.
});

test("Java diary CRUD endpoints and models are removed", () => {
  const backend = "../DoseBuddy_Backend/src/main/java/com/example/dosebuddy/";
  for (const path of [
    "controller/SymptomEntryController.java",
    "dto/SymptomEntryRequest.java",
    "model/SymptomEntry.java",
    "repository/SymptomEntryRepository.java",
    "service/SymptomEntryService.java"
  ]) {
    assert.equal(existsSync(new URL(`${backend}${path}`, import.meta.url)), false, `${path} should be removed`);
  }
});
