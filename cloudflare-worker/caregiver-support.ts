import { serverText } from "./server-localization.ts";

export const CAREGIVER_PERMISSION_COLUMNS = {
  viewMedicationSchedule: "can_view_medication_schedule",
  viewAdherenceHistory: "can_view_adherence_history",
  viewSymptoms: "can_view_symptoms",
  viewWaterIntake: "can_view_water_intake",
  missedDoseAlerts: "receive_missed_dose_alerts",
  patientApprovedChatAlerts: "receive_chatbot_alerts"
} as const;

export type CaregiverPermissions = Record<keyof typeof CAREGIVER_PERMISSION_COLUMNS, boolean>;
type QueryDb = { query(sql: string, values?: unknown[]): Promise<[any[], unknown]> };

const FALSE_PERMISSIONS: CaregiverPermissions = {
  viewMedicationSchedule: false,
  viewAdherenceHistory: false,
  viewSymptoms: false,
  viewWaterIntake: false,
  missedDoseAlerts: false,
  patientApprovedChatAlerts: false
};

export function validateCaregiverPermissions(value: unknown): CaregiverPermissions | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const input = value as Record<string, unknown>;
  const keys = Object.keys(CAREGIVER_PERMISSION_COLUMNS);
  if (Object.keys(input).some(key => !keys.includes(key))) return null;
  for (const key of keys) if (input[key] !== undefined && typeof input[key] !== "boolean") return null;
  return { ...FALSE_PERMISSIONS, ...input } as CaregiverPermissions;
}

export async function caregiverHasPermission(
  db: QueryDb,
  caregiverId: number,
  patientId: number,
  permission: keyof typeof CAREGIVER_PERMISSION_COLUMNS
): Promise<boolean> {
  if (!Number.isSafeInteger(caregiverId) || !Number.isSafeInteger(patientId) || caregiverId <= 0 || patientId <= 0) return false;
  const column = CAREGIVER_PERMISSION_COLUMNS[permission];
  try {
    const [rows] = await db.query(
      `SELECT id FROM caregiver_relationships WHERE caregiver_user_id=? AND patient_id=? AND status='ACTIVE' AND ${column}=1 LIMIT 1`,
      [caregiverId, patientId]
    );
    return rows.length === 1;
  } catch {
    // Missing or partially installed consent schema must never restore the old
    // patient-email authorization shortcut.
    return false;
  }
}

export interface HospitalSearchInput {
  query?: string;
  placeId?: string;
  latitude?: number;
  longitude?: number;
}

export function buildCaregiverMissedDosePayload(occurrenceId: number, language: unknown = "en") {
  return {
    title: serverText("caregiverNotifications.missedTitle", language),
    body: serverText("caregiverNotifications.missedBody", language),
    tag: `caregiver-missed-${occurrenceId}`,
    data: { url: "/", eventType: "caregiver-missed-dose" }
  };
}

export function buildPatientApprovedUpdatePayload(message: string, relationshipId: number, requestId: string, language: unknown = "en") {
  return {
    title: serverText("caregiverNotifications.updateTitle", language),
    body: serverText("caregiverNotifications.updateBody", language, { message }),
    tag: `caregiver-chat-${relationshipId}-${requestId}`,
    data: { url: "/", eventType: "patient-approved-update" }
  };
}

export function validateHospitalSearch(value: unknown): HospitalSearchInput | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const input = value as Record<string, unknown>;
  if (typeof input.placeId === "string" && /^[A-Za-z0-9_-]{10,256}$/.test(input.placeId)) return { placeId: input.placeId };
  if (typeof input.query === "string") {
    const query = input.query.trim();
    if (query.length < 2 || query.length > 120) return null;
    return { query };
  }
  if (typeof input.latitude !== "number" || typeof input.longitude !== "number" ||
      !Number.isFinite(input.latitude) || !Number.isFinite(input.longitude) ||
      input.latitude < -90 || input.latitude > 90 || input.longitude < -180 || input.longitude > 180) return null;
  return { latitude: input.latitude, longitude: input.longitude };
}

export function validatePlaceSuggestionQuery(value: unknown): string | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const query = (value as Record<string, unknown>).query;
  if (typeof query !== "string") return null;
  const normalized = query.trim().replace(/\s+/g, " ");
  return normalized.length >= 3 && normalized.length <= 120 ? normalized : null;
}

/** Search-as-you-type settlement lookup using Photon's OSM-based geocoder. */
export async function searchOpenStreetMapPlaces(query: string, fetcher: typeof fetch = fetch) {
  const url = new URL("https://photon.komoot.io/api/");
  url.searchParams.set("q", query.trim());
  url.searchParams.set("limit", "8");
  url.searchParams.set("lang", "en");
  const response = await fetcher(url, {
    headers: { accept: "application/geo+json, application/json", "user-agent": "DoseBuddy/1.0 (place suggestions)" },
    signal: AbortSignal.timeout(8_000)
  });
  if (!response.ok) throw new Error("PLACES_PROVIDER_FAILED");
  const body = await response.json() as { features?: any[] };
  const seen = new Set<string>();
  return (Array.isArray(body.features) ? body.features : []).flatMap(feature => {
    const properties = feature?.properties || {};
    const placeType = String(properties.osm_value || properties.type || "").toLowerCase();
    if (!properties.name && !properties.street) return [];
    const coordinates = feature?.geometry?.coordinates;
    const longitude = coordinates?.[0], latitude = coordinates?.[1];
    if (!Number.isFinite(latitude) || !Number.isFinite(longitude) || Math.abs(latitude) > 90 || Math.abs(longitude) > 180) return [];
    const label = [properties.name || properties.street, properties.street, properties.district, properties.city, properties.state, properties.country]
      .filter((part, index, all) => typeof part === "string" && part.trim() && all.indexOf(part) === index)
      .join(", ");
    if (!label) return [];
    const identity = `${label.toLocaleLowerCase()}@${latitude.toFixed(4)},${longitude.toFixed(4)}`;
    if (seen.has(identity)) return [];
    seen.add(identity);
    return [{ label, latitude, longitude, placeType }];
  }).slice(0, 6);
}

export async function searchGooglePlaceSuggestions(apiKey: string, query: string, fetcher: typeof fetch = fetch) {
  const response = await fetcher("https://places.googleapis.com/v1/places:autocomplete", {
    method: "POST", signal: AbortSignal.timeout(6000),
    headers: { "content-type": "application/json", "X-Goog-Api-Key": apiKey,
      "X-Goog-FieldMask": "suggestions.placePrediction.placeId,suggestions.placePrediction.text.text" },
    body: JSON.stringify({ input: query })
  });
  if (!response.ok) throw new Error(response.status === 429 ? "PLACES_RATE_LIMITED" : [401, 403].includes(response.status) ? "PLACES_CONFIGURATION_ERROR" : "PLACES_PROVIDER_FAILED");
  const data = await response.json() as { suggestions?: any[] };
  if (!data || typeof data !== "object" || (data.suggestions !== undefined && !Array.isArray(data.suggestions))) throw new Error("PLACES_MALFORMED_RESPONSE");
  return (data.suggestions || []).flatMap(item => {
    const placeId = item?.placePrediction?.placeId;
    const label = item?.placePrediction?.text?.text;
    return typeof placeId === "string" && /^[A-Za-z0-9_-]{10,256}$/.test(placeId) && typeof label === "string" && label.trim()
      ? [{ placeId, label: label.trim(), provider: "google-places" }] : [];
  }).slice(0, 5);
}

export async function resolveGooglePlace(apiKey: string, placeId: string, fetcher: typeof fetch = fetch) {
  const response = await fetcher(`https://places.googleapis.com/v1/places/${encodeURIComponent(placeId)}`, {
    headers: { "X-Goog-Api-Key": apiKey, "X-Goog-FieldMask": "id,displayName,formattedAddress,location" },
    signal: AbortSignal.timeout(6000)
  });
  if (!response.ok) throw new Error(response.status === 429 ? "PLACES_RATE_LIMITED" : [401, 403].includes(response.status) ? "PLACES_CONFIGURATION_ERROR" : "PLACES_PROVIDER_FAILED");
  const place = await response.json() as any;
  const latitude = place?.location?.latitude, longitude = place?.location?.longitude;
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude) || Math.abs(latitude) > 90 || Math.abs(longitude) > 180) throw new Error("PLACES_MALFORMED_RESPONSE");
  return { latitude, longitude, label: String(place.formattedAddress || place.displayName?.text || "Selected location") };
}

export async function searchGoogleHospitals(
  apiKey: string,
  input: HospitalSearchInput,
  fetcher: typeof fetch = fetch,
  maxPages = 3
) {
  if (!apiKey.trim()) throw new Error("HOSPITALS_NOT_CONFIGURED");
  const textQuery = input.query ? `hospitals near ${input.query}` : "hospitals";
  const payload: Record<string, unknown> = { textQuery, pageSize: 20 };
  if (input.latitude !== undefined && input.longitude !== undefined) {
    payload.locationBias = {
      circle: { center: { latitude: input.latitude, longitude: input.longitude }, radius: 10000 }
    };
  }
  const found: any[] = [];
  const seen = new Set<string>();
  let pageToken: string | undefined;
  // Text Search (New) caps results at three pages. Fetch once per user search,
  // then let the frontend reveal the returned results in groups of five.
  for (let page = 0; page < maxPages; page++) {
    const response = await fetcher("https://places.googleapis.com/v1/places:searchText", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "X-Goog-Api-Key": apiKey,
        "X-Goog-FieldMask": "places.id,places.displayName,places.formattedAddress,places.location,places.nationalPhoneNumber,places.googleMapsUri,places.rating,places.currentOpeningHours.openNow,nextPageToken"
      },
      body: JSON.stringify(pageToken ? { ...payload, pageToken } : payload), signal: AbortSignal.timeout(8000)
    });
    if (!response.ok) {
      if (found.length) break; // Retain validated first-page results if a later page fails.
      throw new Error(response.status === 429 ? "HOSPITALS_RATE_LIMITED" : [401, 403].includes(response.status) ? "HOSPITALS_CONFIGURATION_ERROR" : "HOSPITALS_PROVIDER_FAILED");
    }
    const body = await response.json() as { places?: any[]; nextPageToken?: string };
    if (!body || typeof body !== "object" || (body.places !== undefined && !Array.isArray(body.places))) throw new Error("HOSPITALS_MALFORMED_RESPONSE");
    for (const place of body.places || []) {
      const key = String(place?.id || `${place?.displayName?.text}@${place?.location?.latitude},${place?.location?.longitude}`);
      if (!seen.has(key)) { found.push(place); seen.add(key); }
    }
    pageToken = typeof body.nextPageToken === "string" && body.nextPageToken.length <= 2048 ? body.nextPageToken : undefined;
    if (!pageToken) break;
  }
  return found.map(place => {
    const latitude = Number.isFinite(place?.location?.latitude) ? place.location.latitude : null;
    const longitude = Number.isFinite(place?.location?.longitude) ? place.location.longitude : null;
    let distanceKm: number | null = null;
    if (input.latitude !== undefined && input.longitude !== undefined && latitude !== null && longitude !== null) {
      const radians = (value: number) => value * Math.PI / 180;
      const dLat = radians(latitude - input.latitude), dLon = radians(longitude - input.longitude);
      const a = Math.sin(dLat / 2) ** 2 + Math.cos(radians(input.latitude)) * Math.cos(radians(latitude)) * Math.sin(dLon / 2) ** 2;
      distanceKm = Math.round(6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)) * 10) / 10;
    }
    return {
    name: String(place?.displayName?.text || "Hospital"),
    address: String(place?.formattedAddress || "Address unavailable"),
    latitude,
    longitude,
    distanceKm,
    phone: typeof place?.nationalPhoneNumber === "string" ? place.nationalPhoneNumber.slice(0, 40) : null,
    mapsUrl: typeof place?.googleMapsUri === "string" && place.googleMapsUri.startsWith("https://") ? place.googleMapsUri : null,
    placeId: typeof place?.id === "string" ? place.id : null,
    rating: typeof place?.rating === "number" && place.rating >= 0 && place.rating <= 5 ? place.rating : null,
    openNow: typeof place?.currentOpeningHours?.openNow === "boolean" ? place.currentOpeningHours.openNow : null
    };
  });
}

/**
 * OpenStreetMap fallback for environments without Google Places configured.
 * Searches are user initiated, capped, and contain no patient identifiers.
 * The public Overpass service is best-effort and may rate-limit or be unavailable.
 */
export async function searchOpenStreetMapHospitals(
  input: HospitalSearchInput,
  fetcher: typeof fetch = fetch,
  budgetMs = 24_000
) {
  // Match the whole place name without making case or regex punctuation in a
  // user query meaningful to Overpass. Many Indian place names are mapped as
  // place nodes (especially villages), not administrative areas.
  const qlString = (value: string) => value.replace(/[\\"\r\n]/g, character => `\\${character}`);
  const regexLiteral = (value: string) => qlString(value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const query = input.query
    ? (() => {
        // A typed city/state label is not one OSM place name. Match the city
        // component for the direct Overpass fallback after geocoding fails.
        const placeName = regexLiteral(input.query!.split(",").find(part => part.trim())?.trim() || input.query!);
        return `[out:json][timeout:25];area["name"~"^${placeName}$",i]["boundary"="administrative"]->.searchArea;nwr["place"~"^(city|town|village|hamlet|locality|isolated_dwelling|suburb)$"]["name"~"^${placeName}$",i]->.searchPlaces;(` +
          `nwr["amenity"~"^(hospital|clinic|health_post|doctors)$"](area.searchArea);` +
          `nwr["healthcare"~"^(hospital|clinic|centre|doctor)$"](area.searchArea);` +
          `nwr["amenity"~"^(hospital|clinic|health_post|doctors)$"](around.searchPlaces:20000);` +
          `nwr["healthcare"~"^(hospital|clinic|centre|doctor)$"](around.searchPlaces:20000);` +
          `);out center tags 100;`;
      })()
    : `[out:json][timeout:15];(nwr["amenity"~"^(hospital|clinic|health_post|doctors)$"](around:10000,${input.latitude},${input.longitude});nwr["healthcare"~"^(hospital|clinic|centre|doctor)$"](around:10000,${input.latitude},${input.longitude}););out center tags 50;`;
  let body: { elements?: any[] } | undefined;
  const deadline = Date.now() + budgetMs;
  // These public instances are best-effort rather than an SLA-backed directory.
  // The official endpoint is tried first, then independent global/regional fallbacks.
  for (const endpoint of [
    "https://overpass-api.de/api/interpreter",
    "https://overpass.private.coffee/api/interpreter",
    "https://ovp.dresel.systems/api-as/interpreter"
  ]) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    try {
      const response = await fetcher(endpoint, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded;charset=UTF-8",
          "accept": "application/json",
          "user-agent": "DoseBuddy/1.0 (hospital locator)"
        },
        body: `data=${encodeURIComponent(query)}`,
        signal: AbortSignal.timeout(Math.min(8_000, remaining))
      });
      if (!response.ok) continue;
      const result = await response.json() as { elements?: any[] };
      if (Array.isArray(result.elements)) { body = result; break; }
    } catch {
      // Try the next documented public instance; don't expose provider errors.
    }
  }
  if (!body) throw new Error("HOSPITALS_PROVIDER_FAILED");
  const radians = (value: number) => value * Math.PI / 180;
  const seen = new Set<string>();
  return (Array.isArray(body.elements) ? body.elements : []).map(element => {
    const osmType = ["node", "way", "relation"].includes(element?.type) ? element.type : null;
    const id = Number.isSafeInteger(element?.id) ? element.id : null;
    const identity = osmType && id !== null ? `${osmType}/${id}` : null;
    if (identity && seen.has(identity)) return null;
    if (identity) seen.add(identity);
    const latitude = Number.isFinite(element?.lat) ? element.lat : element?.center?.lat;
    const longitude = Number.isFinite(element?.lon) ? element.lon : element?.center?.lon;
    const hasCoordinates = Number.isFinite(latitude) && Number.isFinite(longitude);
    let distanceKm: number | null = null;
    if (!input.query && hasCoordinates) {
      const dLat = radians(latitude - input.latitude!), dLon = radians(longitude - input.longitude!);
      const a = Math.sin(dLat / 2) ** 2 + Math.cos(radians(input.latitude!)) * Math.cos(radians(latitude)) * Math.sin(dLon / 2) ** 2;
      distanceKm = Math.round(6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)) * 10) / 10;
    }
    const tags = element?.tags || {};
    const amenity = String(tags.amenity || "");
    const healthcare = String(tags.healthcare || "");
    const facilityType = amenity === "hospital" || healthcare === "hospital" ? "Hospital"
      : amenity === "health_post" ? "Health post"
      : amenity === "clinic" || healthcare === "clinic" ? "Clinic"
      : amenity === "doctors" || healthcare === "doctor" ? "Doctor's office"
      : healthcare === "centre" ? "Health centre"
      : "Healthcare facility";
    const address = [tags["addr:housenumber"], tags["addr:street"], tags["addr:suburb"], tags["addr:city"]].filter(Boolean).join(", ");
    return {
      name: String(tags.name || tags["name:en"] || facilityType),
      facilityType,
      address: address || "Address not listed",
      latitude: hasCoordinates ? latitude : null,
      longitude: hasCoordinates ? longitude : null,
      distanceKm,
      phone: typeof (tags.phone || tags["contact:phone"]) === "string" ? String(tags.phone || tags["contact:phone"]).slice(0, 40) : null,
      mapsUrl: osmType && id !== null ? `https://www.openstreetmap.org/${osmType}/${id}` : null,
      mapProvider: "OpenStreetMap"
    };
  }).filter((hospital): hospital is NonNullable<typeof hospital> => hospital !== null && hospital.latitude !== null && hospital.longitude !== null).slice(0, 30);
}
