// Country is inferred from the incoming connection, never from a caregiver
// or a patient-supplied recipient ID. A VPN can make this hint inaccurate.
const REGIONS = {
  IN: { name: "India", emergency: "112", ambulance: "108" },
  US: { name: "United States", emergency: "911" },
  CA: { name: "Canada", emergency: "911" },
  GB: { name: "United Kingdom", emergency: "999" },
  AU: { name: "Australia", emergency: "000" }
} as const;

export function emergencyRegionForCountry(country: unknown) {
  if (typeof country !== "string" || !Object.hasOwn(REGIONS, country.toUpperCase())) return null;
  const code = country.toUpperCase() as keyof typeof REGIONS;
  return { country: code, ...REGIONS[code] };
}
