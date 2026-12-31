import test from "node:test";
import assert from "node:assert/strict";
import { applyEmergencyLocationAccuracy } from "../scripts/migration/emergency-location-accuracy.mjs";

test("accuracy migration adds its column once and preserves existing emergency rows", async () => {
  let column: any = null;
  const event = { id: "existing-event", latitude: 12.5, longitude: 77.6 };
  let alters = 0;
  const db = { async query(sql: string) {
    if (sql.includes("information_schema.tables")) return [[{ n: 1 }], []];
    if (sql.includes("information_schema.columns")) return [column ? [column] : [], []];
    if (sql.startsWith("ALTER TABLE emergency_events ADD COLUMN accuracy_m")) {
      alters++;
      column = { dataType: "decimal", numericPrecision: 8, numericScale: 2, isNullable: "YES" };
      return [{ affectedRows: 0 }, []];
    }
    throw new Error(`Unexpected query: ${sql}`);
  } };
  assert.deepEqual(await applyEmergencyLocationAccuracy(db), { applied: true });
  assert.deepEqual(await applyEmergencyLocationAccuracy(db), { applied: false });
  assert.equal(alters, 1);
  assert.deepEqual(event, { id: "existing-event", latitude: 12.5, longitude: 77.6 });
});

test("accuracy migration rejects an incompatible existing column", async () => {
  const db = { async query(sql: string) {
    if (sql.includes("information_schema.tables")) return [[{ n: 1 }], []];
    return [[{ dataType: "varchar", numericPrecision: null, numericScale: null, isNullable: "YES" }], []];
  } };
  await assert.rejects(applyEmergencyLocationAccuracy(db), /Unexpected emergency accuracy column definition/);
});
