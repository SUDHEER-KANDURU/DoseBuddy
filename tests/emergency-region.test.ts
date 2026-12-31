import test from "node:test";
import assert from "node:assert/strict";
import { emergencyRegionForCountry } from "../cloudflare-worker/emergency-region.ts";

test("connection country maps only to verified emergency numbers", () => {
  assert.deepEqual(emergencyRegionForCountry("IN"), { country: "IN", name: "India", emergency: "112", ambulance: "108" });
  assert.equal(emergencyRegionForCountry("US")?.emergency, "911");
  assert.equal(emergencyRegionForCountry("CA")?.emergency, "911");
  assert.equal(emergencyRegionForCountry("GB")?.emergency, "999");
  assert.equal(emergencyRegionForCountry("AU")?.emergency, "000");
  assert.equal(emergencyRegionForCountry("ZZ"), null);
  assert.equal(emergencyRegionForCountry(null), null);
});
