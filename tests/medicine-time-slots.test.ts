import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const html = readFileSync(new URL("../DoseBuddy_frontend/index.html", import.meta.url), "utf8");
const source = readFileSync(new URL("../DoseBuddy_frontend/app.js", import.meta.url), "utf8");
const start = source.indexOf("function validateMedicineTimeSlots(");
const end = source.indexOf("function setupMedicineForm()", start);
const validate = runInNewContext(`${source.slice(start, end)}\nvalidateMedicineTimeSlots`, {}) as
  (morning: string, afternoon: string, evening: string) => string;

test("three labelled medicine times cover a full day with no overlap", () => {
  assert.equal(validate("00:00", "12:00", "17:00"), "");
  assert.equal(validate("11:59", "16:59", "23:59"), "");
  assert.equal(validate("", "", "21:00"), "");
  assert.match(validate("12:00", "", ""), /Morning/);
  assert.match(validate("", "11:59", ""), /Afternoon/);
  assert.match(validate("", "", "16:59"), /Evening/);
  for (const [id, min, max] of [["time-1", "00:00", "11:59"], ["time-2", "12:00", "16:59"], ["time-3", "17:00", "23:59"]]) {
    assert.match(html, new RegExp(`id="${id}" min="${min}" max="${max}"`));
  }
});
