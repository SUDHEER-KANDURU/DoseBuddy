export const CAREGIVER_PERMISSION_COLUMNS = {
  viewMedicationSchedule: "can_view_medication_schedule",
  viewAdherenceHistory: "can_view_adherence_history",
  missedDoseAlerts: "receive_missed_dose_alerts",
  patientApprovedChatAlerts: "receive_chatbot_alerts"
} as const;

export type CaregiverPermissions = Record<keyof typeof CAREGIVER_PERMISSION_COLUMNS, boolean>;
type QueryDb = { query(sql: string, values?: unknown[]): Promise<[any[], unknown]> };

const FALSE_PERMISSIONS: CaregiverPermissions = {
  viewMedicationSchedule: false,
  viewAdherenceHistory: false,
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
  latitude?: number;
  longitude?: number;
}

export function buildCaregiverMissedDosePayload(occurrenceId: number) {
  return {
    title: "DoseBuddy",
    body: "A linked person has a dose that may need attention.",
    tag: `caregiver-missed-${occurrenceId}`,
    data: { url: "/", eventType: "caregiver-missed-dose" }
  };
}

export function buildPatientApprovedUpdatePayload(message: string, relationshipId: number, requestId: string) {
  return {
    title: "DoseBuddy · Patient update",
    body: `Patient-reported information: ${message}`,
    tag: `caregiver-chat-${relationshipId}-${requestId}`,
    data: { url: "/", eventType: "patient-approved-update" }
  };
}

export function validateHospitalSearch(value: unknown): HospitalSearchInput | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const input = value as Record<string, unknown>;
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
    signal: AbortSignal.timeout(5_000)
  });
  if (!response.ok) throw new Error("PLACES_PROVIDER_FAILED");
  const body = await response.json() as { features?: any[] };
  const allowedPlaces = new Set(["city", "town", "village", "hamlet", "locality", "suburb", "neighbourhood", "isolated_dwelling"]);
  const seen = new Set<string>();
  return (Array.isArray(body.features) ? body.features : []).flatMap(feature => {
    const properties = feature?.properties || {};
    const placeType = String(properties.osm_value || properties.type || "").toLowerCase();
    if (properties.osm_key && properties.osm_key !== "place") return [];
    if (!allowedPlaces.has(placeType)) return [];
    const coordinates = feature?.geometry?.coordinates;
    const longitude = Number(coordinates?.[0]), latitude = Number(coordinates?.[1]);
    if (!Number.isFinite(latitude) || !Number.isFinite(longitude) || Math.abs(latitude) > 90 || Math.abs(longitude) > 180) return [];
    const label = [properties.name, properties.district, properties.city, properties.state, properties.country]
      .filter((part, index, all) => typeof part === "string" && part.trim() && all.indexOf(part) === index)
      .join(", ");
    if (!label) return [];
    const identity = `${label.toLocaleLowerCase()}@${latitude.toFixed(4)},${longitude.toFixed(4)}`;
    if (seen.has(identity)) return [];
    seen.add(identity);
    return [{ label, latitude, longitude, placeType }];
  }).slice(0, 6);
}

export async function searchGoogleHospitals(
  apiKey: string,
  input: HospitalSearchInput,
  fetcher: typeof fetch = fetch
) {
  if (!apiKey.trim()) throw new Error("HOSPITALS_NOT_CONFIGURED");
  const textQuery = input.query || "Hospitals near my current location";
  const payload: Record<string, unknown> = { textQuery };
  if (input.latitude !== undefined && input.longitude !== undefined) {
    payload.locationBias = {
      circle: { center: { latitude: input.latitude, longitude: input.longitude }, radius: 5000 }
    };
  }
  const response = await fetcher("https://places.googleapis.com/v1/places:searchText", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "X-Goog-Api-Key": apiKey,
      "X-Goog-FieldMask": "places.displayName,places.formattedAddress,places.location,places.nationalPhoneNumber,places.googleMapsUri"
    },
    body: JSON.stringify(payload)
  });
  if (!response.ok) throw new Error("HOSPITALS_PROVIDER_FAILED");
  const body = await response.json() as { places?: any[] };
  return (Array.isArray(body.places) ? body.places : []).slice(0, 10).map(place => {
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
    mapsUrl: typeof place?.googleMapsUri === "string" && place.googleMapsUri.startsWith("https://") ? place.googleMapsUri : null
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
  fetcher: typeof fetch = fetch
) {
  // Match the whole place name without making case or regex punctuation in a
  // user query meaningful to Overpass. Many Indian place names are mapped as
  // place nodes (especially villages), not administrative areas.
  const qlString = (value: string) => value.replace(/[\\"\r\n]/g, character => `\\${character}`);
  const regexLiteral = (value: string) => qlString(value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const query = input.query
    ? (() => {
        const placeName = regexLiteral(input.query);
        return `[out:json][timeout:25];area["name"~"^${placeName}$",i]["boundary"="administrative"]->.searchArea;nwr["place"~"^(city|town|village|hamlet|locality|isolated_dwelling|suburb)$"]["name"~"^${placeName}$",i]->.searchPlaces;(` +
          `nwr["amenity"~"^(hospital|clinic|health_post|doctors)$"](area.searchArea);` +
          `nwr["healthcare"~"^(hospital|clinic|centre|doctor)$"](area.searchArea);` +
          `nwr["amenity"~"^(hospital|clinic|health_post|doctors)$"](around.searchPlaces:20000);` +
          `nwr["healthcare"~"^(hospital|clinic|centre|doctor)$"](around.searchPlaces:20000);` +
          `);out center tags 100;`;
      })()
    : `[out:json][timeout:15];(nwr["amenity"~"^(hospital|clinic|health_post|doctors)$"](around:10000,${input.latitude},${input.longitude});nwr["healthcare"~"^(hospital|clinic|centre|doctor)$"](around:10000,${input.latitude},${input.longitude}););out center tags 50;`;
  let body: { elements?: any[] } | undefined;
  // These public instances are best-effort rather than an SLA-backed directory.
  // The official endpoint is tried first, then independent global/regional fallbacks.
  for (const endpoint of [
    "https://overpass-api.de/api/interpreter",
    "https://overpass.private.coffee/api/interpreter",
    "https://ovp.dresel.systems/api-as/interpreter"
  ]) {
    try {
      const response = await fetcher(endpoint, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded;charset=UTF-8",
          "accept": "application/json",
          "user-agent": "DoseBuddy/1.0 (hospital locator)"
        },
        body: `data=${encodeURIComponent(query)}`,
        signal: AbortSignal.timeout(8_000)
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
