import test from "node:test";
import assert from "node:assert/strict";
import { buildGoogleMapsHospitalEmbedUrl, buildGoogleMapsHospitalSearchUrl, buildHospitalDirectionsUrl, fetchPlaceSuggestions, normalizePlaceSuggestions } from "../DoseBuddy_frontend/location-search.js";

test("browser place fallback keeps villages and streets while rejecting malformed coordinates", () => {
  const places = normalizePlaceSuggestions({ features: [
    { properties: { name: "Kothapalli", osm_key: "place", osm_value: "village", district: "Chittoor", state: "Andhra Pradesh" }, geometry: { coordinates: [79.4, 13.6] } },
    { properties: { name: "A road", osm_key: "highway", osm_value: "residential" }, geometry: { coordinates: [79.4, 13.6] } },
    { properties: { name: "Broken", osm_key: "place", osm_value: "village" }, geometry: { coordinates: [181, 91] } }
  ] });
  assert.deepEqual(places, [
    { label: "Kothapalli, Chittoor, Andhra Pradesh", latitude: 13.6, longitude: 79.4, placeType: "village" },
    { label: "A road", latitude: 13.6, longitude: 79.4, placeType: "residential" }
  ]);
});

test("directions target a specific provider place or verified coordinates", () => {
  const url = new URL(buildHospitalDirectionsUrl({ name: "A & B Hospital", latitude: 13.6, longitude: 79.4, placeId: "ChIJ1234567890" }));
  assert.equal(url.searchParams.get("destination"), "13.6,79.4");
  assert.equal(url.searchParams.get("destination_place_id"), "ChIJ1234567890");
  assert.equal(url.searchParams.get("api"), "1");
});

test("map fallback preserves the selected settlement and creates safe Google Maps URLs", () => {
  const place = "Kothapalli, Andhra Pradesh & nearby";
  const search = new URL(buildGoogleMapsHospitalSearchUrl(place));
  const embed = new URL(buildGoogleMapsHospitalEmbedUrl(place));
  assert.equal(search.origin + search.pathname, "https://www.google.com/maps/search/");
  assert.equal(search.searchParams.get("query"), `hospitals and clinics near ${place}`);
  assert.equal(embed.origin + embed.pathname, "https://www.google.com/maps");
  assert.equal(embed.searchParams.get("q"), `hospitals and clinics near ${place}`);
  assert.equal(embed.searchParams.get("output"), "embed");
});

test("typeahead uses a browser-side Photon fallback when the Worker returns 502", async () => {
  let requested = "";
  const suggestions = await fetchPlaceSuggestions("Kothapalli", async () => new Response(JSON.stringify({ message: "unavailable" }), { status: 502 }), new AbortController().signal, async input => {
    requested = String(input);
    return new Response(JSON.stringify({ features: [{ properties: { name: "Kothapalli", osm_key: "place", osm_value: "village", state: "Andhra Pradesh" }, geometry: { coordinates: [79.4, 13.6] } }] }), { status: 200 });
  });
  assert.match(requested, /^https:\/\/photon\.komoot\.io\/api\//);
  assert.match(requested, /q=Kothapalli/);
  assert.deepEqual(suggestions[0], { label: "Kothapalli, Andhra Pradesh", latitude: 13.6, longitude: 79.4, placeType: "village" });
});

test("typeahead does not issue fallback requests for an aborted stale query", async () => {
  const controller = new AbortController(); controller.abort();
  await assert.rejects(fetchPlaceSuggestions("Old query", async () => { throw new Error("aborted"); }, controller.signal, async () => {
    throw new Error("must not issue stale lookup");
  }));
});

test("typeahead preserves a safe Worker rate-limit message if the public fallback also fails", async () => {
  await assert.rejects(
    fetchPlaceSuggestions("Chittoor", async () => Response.json({ message: "Place search is busy. Please wait and try again." }, { status: 429 }), new AbortController().signal, async () => { throw new Error("network detail"); }),
    /Place search is busy\. Please wait and try again\./
  );
});
