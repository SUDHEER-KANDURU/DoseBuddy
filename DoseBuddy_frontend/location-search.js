const PLACE_TYPES = new Set(["city", "town", "village", "hamlet", "locality", "suburb", "neighbourhood", "isolated_dwelling"]);

/** Normalize Photon place features before showing them in the location picker. */
export function normalizePlaceSuggestions(body) {
    const seen = new Set();
    return (Array.isArray(body?.features) ? body.features : []).flatMap(feature => {
        const properties = feature?.properties || {};
        const type = String(properties.osm_value || properties.type || "").toLowerCase();
        if ((properties.osm_key && properties.osm_key !== "place") || !PLACE_TYPES.has(type)) return [];
        const [longitude, latitude] = feature?.geometry?.coordinates || [];
        if (!Number.isFinite(latitude) || !Number.isFinite(longitude) || Math.abs(latitude) > 90 || Math.abs(longitude) > 180) return [];
        const label = [properties.name, properties.district, properties.city, properties.state, properties.country]
            .filter((part, index, all) => typeof part === "string" && part.trim() && all.indexOf(part) === index)
            .join(", ");
        if (!label) return [];
        const identity = `${label.toLocaleLowerCase()}@${latitude.toFixed(4)},${longitude.toFixed(4)}`;
        if (seen.has(identity)) return [];
        seen.add(identity);
        return [{ label, latitude, longitude, placeType: type }];
    }).slice(0, 6);
}

/** Try the authenticated Worker first, then Photon directly from the browser. */
export async function fetchPlaceSuggestions(query, requestWorker, signal, fetcher = fetch) {
    try {
        const response = await requestWorker();
        const data = await response.json();
        if (response.ok) {
            const suggestions = Array.isArray(data?.suggestions) ? data.suggestions : [];
            if (suggestions.length) return suggestions;
        }
    } catch (error) {
        if (signal?.aborted || error?.name === "AbortError") throw error;
    }
    const url = new URL("https://photon.komoot.io/api/");
    url.searchParams.set("q", String(query || "").trim());
    url.searchParams.set("limit", "8");
    url.searchParams.set("lang", "en");
    const fallbackSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(5000)]) : AbortSignal.timeout(5000);
    const response = await fetcher(url, { headers: { accept: "application/geo+json, application/json" }, signal: fallbackSignal });
    if (!response.ok) throw new Error("PLACE_SUGGESTIONS_UNAVAILABLE");
    return normalizePlaceSuggestions(await response.json());
}

export function buildGoogleMapsHospitalSearchUrl(query) {
    const url = new URL("https://www.google.com/maps/search/");
    url.searchParams.set("api", "1");
    url.searchParams.set("query", `hospitals and clinics near ${String(query || "").trim()}`);
    return url.href;
}

export function buildGoogleMapsHospitalEmbedUrl(query) {
    const url = new URL("https://www.google.com/maps");
    url.searchParams.set("q", `hospitals and clinics near ${String(query || "").trim()}`);
    url.searchParams.set("output", "embed");
    return url.href;
}
