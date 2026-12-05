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
