import test from "node:test";
import assert from "node:assert/strict";
import { buildCaregiverMissedDosePayload, buildPatientApprovedUpdatePayload, caregiverHasPermission, resolveGooglePlace, searchGoogleHospitals, searchGooglePlaceSuggestions, searchOpenStreetMapHospitals, searchOpenStreetMapPlaces, validateCaregiverPermissions, validateHospitalSearch, validatePlaceSuggestionQuery } from "../cloudflare-worker/caregiver-support.ts";

test("caregiver permissions reject unknown values and default every omitted grant to off", () => {
  assert.equal(validateCaregiverPermissions(null), null);
  assert.equal(validateCaregiverPermissions({ receiveChatbotAlerts: "yes" }), null);
  assert.deepEqual(validateCaregiverPermissions({ viewMedicationSchedule: true }), {
    viewMedicationSchedule: true,
    viewAdherenceHistory: false,
    viewSymptoms: false,
    viewWaterIntake: false,
    missedDoseAlerts: false,
    patientApprovedChatAlerts: false
  });
});

test("caregiver read permission requires an active explicit relationship and fails closed on missing schema", async () => {
  const run = async (rows: any[], error?: Error) => caregiverHasPermission({
    async query(sql, values) {
      assert.match(sql, /caregiver_relationships/);
      assert.match(sql, /status='ACTIVE'/);
      assert.deepEqual(values, [8, 4]);
      if (error) throw error;
      return [rows, undefined];
    }
  }, 8, 4, "viewMedicationSchedule");
  assert.equal(await run([{ id: 1 }]), true);
  assert.equal(await run([]), false);
  assert.equal(await run([], new Error("table missing")), false);
});

test("hospital search accepts a city query or valid coordinates and rejects malformed location", () => {
  assert.deepEqual(validateHospitalSearch({ query: "Chennai" }), { query: "Chennai" });
  assert.deepEqual(validateHospitalSearch({ latitude: 13.08, longitude: 80.27 }), { latitude: 13.08, longitude: 80.27 });
  assert.equal(validateHospitalSearch({ latitude: 91, longitude: 181 }), null);
  assert.equal(validateHospitalSearch({ query: "x" }), null);
  assert.equal(validateHospitalSearch({ query: "a".repeat(121) }), null);
});

test("place suggestion query validation normalizes whitespace and bounds input", () => {
  assert.equal(validatePlaceSuggestionQuery({ query: "  small   village  " }), "small village");
  assert.equal(validatePlaceSuggestionQuery({ query: "ab" }), null);
  assert.equal(validatePlaceSuggestionQuery({ query: "x".repeat(121) }), null);
  assert.equal(validatePlaceSuggestionQuery({ query: ["village"] }), null);
});

test("place autocomplete resolves village suggestions to coordinates with safe display labels", async () => {
  let requestUrl = "";
  const suggestions = await searchOpenStreetMapPlaces("my small village", async input => {
    requestUrl = String(input);
    return new Response(JSON.stringify({ features: [
      { properties: { name: "Small Village", osm_key: "place", osm_value: "village", district: "Local District", state: "Andhra Pradesh", country: "India" }, geometry: { coordinates: [79.4, 13.6] } },
      { properties: { name: "Unrelated road", osm_key: "highway", osm_value: "residential" }, geometry: { coordinates: [79.41, 13.61] } },
      { properties: { name: "Broken", osm_key: "place", osm_value: "hamlet" }, geometry: { coordinates: [200, 91] } }
    ] }), { status: 200 });
  });
  assert.match(requestUrl, /^https:\/\/photon\.komoot\.io\/api\//);
  assert.match(requestUrl, /q=my\+small\+village/);
  assert.deepEqual(suggestions, [
    { label: "Small Village, Local District, Andhra Pradesh, India", latitude: 13.6, longitude: 79.4, placeType: "village" },
    { label: "Unrelated road", latitude: 13.61, longitude: 79.41, placeType: "residential" }
  ]);
});

test("hospital provider uses a POST body for location and returns only safe listing fields", async () => {
  let sentUrl = "";
  let sent: RequestInit | undefined;
  const results = await searchGoogleHospitals("configured-test-key", { latitude: 13.08, longitude: 80.27 }, async (input, init) => {
    sentUrl = String(input);
    sent = init;
    return new Response(JSON.stringify({ places: [{
      displayName: { text: "Test Hospital" }, formattedAddress: "Test Road", location: { latitude: 13.1, longitude: 80.3 },
      nationalPhoneNumber: "+91 5550000000", googleMapsUri: "https://maps.google.com/test", internal: "ignored"
    }] }), { status: 200, headers: { "content-type": "application/json" } });
  });
  assert.equal(sentUrl, "https://places.googleapis.com/v1/places:searchText");
  assert.equal(sent?.method, "POST");
  assert.equal(JSON.parse(String(sent?.body)).locationBias.circle.center.latitude, 13.08);
  assert.deepEqual(results[0], {
    name: "Test Hospital", address: "Test Road", latitude: 13.1, longitude: 80.3,
    distanceKm: 3.9, phone: "+91 5550000000", mapsUrl: "https://maps.google.com/test", placeId: null, rating: null, openNow: null
  });
});

test("Google autocomplete accepts general places and resolves the selected place", async () => {
  const suggestions = await searchGooglePlaceSuggestions("test-key", "Railway station", async (url, init) => {
    assert.match(String(url), /places:autocomplete$/);
    assert.equal(JSON.parse(String(init?.body)).input, "Railway station");
    return Response.json({ suggestions: [{ placePrediction: { placeId: "ChIJ1234567890", text: { text: "Railway Station, Chittoor" } } }] });
  });
  assert.deepEqual(suggestions, [{ placeId: "ChIJ1234567890", label: "Railway Station, Chittoor", provider: "google-places" }]);
  const place = await resolveGooglePlace("test-key", suggestions[0].placeId, async url => {
    assert.match(String(url), /ChIJ1234567890$/);
    return Response.json({ formattedAddress: "Railway Station, Chittoor", location: { latitude: 13.2, longitude: 79.1 } });
  });
  assert.deepEqual(place, { label: "Railway Station, Chittoor", latitude: 13.2, longitude: 79.1 });
});

test("provider empty, rate limited, and malformed responses remain distinct", async () => {
  assert.deepEqual(await searchGooglePlaceSuggestions("key", "Apollo", async () => Response.json({})), []);
  await assert.rejects(searchGooglePlaceSuggestions("key", "Apollo", async () => new Response("", { status: 429 })), /PLACES_RATE_LIMITED/);
  await assert.rejects(searchGooglePlaceSuggestions("key", "Apollo", async () => new Response("", { status: 403 })), /PLACES_CONFIGURATION_ERROR/);
  await assert.rejects(searchGooglePlaceSuggestions("key", "Apollo", async () => Response.json({ suggestions: {} })), /PLACES_MALFORMED_RESPONSE/);
  assert.deepEqual(await searchGoogleHospitals("key", { query: "Chittoor" }, async () => Response.json({})), []);
  await assert.rejects(searchGoogleHospitals("key", { query: "Chittoor" }, async () => new Response("", { status: 429 })), /HOSPITALS_RATE_LIMITED/);
  await assert.rejects(searchGoogleHospitals("key", { query: "Chittoor" }, async () => Response.json({ places: {} })), /HOSPITALS_MALFORMED_RESPONSE/);
});

test("hospital Text Search follows provider page tokens once and removes duplicate places", async () => {
  const requests: any[] = [];
  const hospitals = await searchGoogleHospitals("key", { latitude: 13.2, longitude: 79.1 }, async (_url, init) => {
    requests.push(JSON.parse(String(init?.body)));
    return Response.json(requests.length === 1
      ? { places: [{ id: "ChIJ1234567890", displayName: { text: "A" }, location: { latitude: 13.2, longitude: 79.1 } }], nextPageToken: "second-page" }
      : { places: [{ id: "ChIJ1234567890", displayName: { text: "A" } }, { id: "ChIJ0987654321", displayName: { text: "B" }, location: { latitude: 13.3, longitude: 79.2 } }] });
  });
  assert.equal(requests.length, 2);
  assert.equal(requests[1].pageToken, "second-page");
  assert.equal(hospitals.length, 2);
  assert.deepEqual(hospitals.map(row => row.name), ["A", "B"]);
});

test("urgent hospital lookup returns the first Google page without waiting for pagination", async () => {
  let calls = 0;
  const hospitals = await searchGoogleHospitals("key", { latitude: 13.2, longitude: 79.1 }, async () => {
    calls++;
    return Response.json({ places: [{ id: "ChIJ1234567890", displayName: { text: "A" }, location: { latitude: 13.2, longitude: 79.1 } }], nextPageToken: "second-page" });
  }, 1);
  assert.equal(calls, 1);
  assert.equal(hospitals[0].name, "A");
});

test("caregiver notification payloads disclose only generic missed-dose text or an explicit patient update", () => {
  const missed = buildCaregiverMissedDosePayload(45);
  assert.equal(missed.body, "A linked person has a dose that may need attention.");
  assert.equal(JSON.stringify(missed).includes("medication"), false);
  const update = buildPatientApprovedUpdatePayload("I felt dizzy this morning", 8, "aabbccdd-1234-5678");
  assert.equal(update.body, "Patient-reported information: I felt dizzy this morning");
  assert.equal(update.data.eventType, "patient-approved-update");
});

test("hospital search fails closed when provider is unconfigured or unavailable", async () => {
  await assert.rejects(searchGoogleHospitals("", { query: "Pune" }), /HOSPITALS_NOT_CONFIGURED/);
  await assert.rejects(searchGoogleHospitals("key", { query: "Pune" }, async () => new Response("", { status: 503 })), /HOSPITALS_PROVIDER_FAILED/);
});

test("OpenStreetMap hospital search handles city and coordinate queries and returns map-ready points", async () => {
  const bodies: string[] = [];
  const fetcher: typeof fetch = async (_input, init) => {
    bodies.push(String(init?.body));
    return new Response(JSON.stringify({ elements: [
      { type: "node", id: 71, lat: 13.1, lon: 80.3, tags: { name: "Local Hospital", "addr:street": "Test Road", phone: "+91 5550000000" } },
      { type: "way", id: 72, center: { lat: 13.12, lon: 80.31 }, tags: { name: "Second Hospital" } }
    ] }), { status: 200, headers: { "content-type": "application/json" } });
  };
  const city = await searchOpenStreetMapHospitals({ query: 'Chennai "Central"' }, fetcher);
  const cityQuery = decodeURIComponent(bodies[0]);
  assert.match(cityQuery, /area\["name"~"\^Chennai \\\"Central\\\"\$",i\]/);
  assert.match(cityQuery, /nwr\["place"~"\^\(city\|town\|village\|hamlet\|locality/);
  assert.match(cityQuery, /around\.searchPlaces:20000/);
  assert.match(cityQuery, /health_post/);
  assert.equal(city[0].name, "Local Hospital");
  assert.equal(city[0].mapsUrl, "https://www.openstreetmap.org/node/71");
  assert.equal(city[0].mapProvider, "OpenStreetMap");
  const nearby = await searchOpenStreetMapHospitals({ latitude: 13.08, longitude: 80.27 }, fetcher);
  assert.match(decodeURIComponent(bodies[1]), /around:10000,13\.08,80\.27/);
  assert.equal(nearby.length, 2);
  assert.equal(typeof nearby[0].distanceKm, "number");
  assert.equal(nearby[1].latitude, 13.12);
});

test("OpenStreetMap city search matches lowercase village names and labels/deduplicates rural facilities", async () => {
  let queryText = "";
  const facilities = await searchOpenStreetMapHospitals({ query: "tirupati" }, async (_input, init) => {
    queryText = decodeURIComponent(String(init?.body));
    return new Response(JSON.stringify({ elements: [
      { type: "node", id: 101, lat: 13.63, lon: 79.42, tags: { name: "Tirupati District Hospital", amenity: "hospital" } },
      { type: "node", id: 101, lat: 13.63, lon: 79.42, tags: { name: "Tirupati District Hospital", amenity: "hospital", healthcare: "hospital" } },
      { type: "way", id: 202, center: { lat: 13.64, lon: 79.43 }, tags: { name: "Village Primary Health Centre", healthcare: "centre" } },
      { type: "node", id: 303, lat: 13.65, lon: 79.44, tags: { name: "Rural Clinic", amenity: "clinic" } },
      { type: "node", id: 404, lat: 13.66, lon: 79.45, tags: { name: "Village Health Post", amenity: "health_post" } },
      { type: "node", id: 505, lat: 13.67, lon: 79.46, tags: { name: "Village Doctor", healthcare: "doctor" } }
    ] }), { status: 200 });
  });
  assert.match(queryText, /area\["name"~"\^tirupati\$",i\]/);
  assert.match(queryText, /nwr\["place"~"\^\(city\|town\|village\|hamlet/);
  assert.match(queryText, /\(around\.searchPlaces:20000\)/);
  assert.deepEqual(facilities.map(row => row.facilityType), ["Hospital", "Health centre", "Clinic", "Health post", "Doctor's office"]);
  assert.equal(facilities.length, 5, "same OSM object returned by multiple tags is listed once");
});

test("OpenStreetMap place query escapes regex punctuation in literal names", async () => {
  let queryText = "";
  await searchOpenStreetMapHospitals({ query: "A.+Town" }, async (_input, init) => {
    queryText = decodeURIComponent(String(init?.body));
    return new Response(JSON.stringify({ elements: [] }), { status: 200 });
  });
  assert.ok(queryText.includes("A\\\\.\\\\+Town"), "regex punctuation is escaped before it reaches Overpass");
});

test("OpenStreetMap direct fallback matches the city in a city/state label", async () => {
  let queryText = "";
  await searchOpenStreetMapHospitals({ query: "Chittoor, Andhra Pradesh" }, async (_input, init) => {
    queryText = decodeURIComponent(String(init?.body));
    return new Response(JSON.stringify({ elements: [] }), { status: 200 });
  });
  assert.match(queryText, /area\["name"~"\^Chittoor\$",i\]/);
  assert.doesNotMatch(queryText, /Chittoor, Andhra Pradesh/);
});

test("OpenStreetMap hospital search fails clearly on provider and transport failures", async () => {
  await assert.rejects(searchOpenStreetMapHospitals({ query: "Pune" }, async () => new Response("", { status: 429 })), /HOSPITALS_PROVIDER_FAILED/);
  await assert.rejects(searchOpenStreetMapHospitals({ query: "Pune" }, async () => { throw new Error("network"); }), /HOSPITALS_PROVIDER_FAILED/);
});

test("OpenStreetMap search falls back when the global endpoint is overloaded or returns an error document", async () => {
  const endpoints: string[] = [];
  const hospitals = await searchOpenStreetMapHospitals({ query: "Chennai" }, async input => {
    endpoints.push(String(input));
    return endpoints.length < 3
      ? new Response("provider error html", { status: 200 })
      : new Response(JSON.stringify({ elements: [{ type: "node", id: 3, lat: 13, lon: 80, tags: { name: "Fallback Hospital" } }] }), { status: 200 });
  });
  assert.deepEqual(endpoints, [
    "https://overpass-api.de/api/interpreter",
    "https://overpass.private.coffee/api/interpreter",
    "https://ovp.dresel.systems/api-as/interpreter"
  ]);
  assert.equal(hospitals[0].name, "Fallback Hospital");
});
