import { buildHospitalDirectionsUrl } from "./location-search.js";

let activeMap = null;

export function clearHospitalMap() {
    if (activeMap) { activeMap.remove(); activeMap = null; }
}

export function hospitalResultsSummary(count, visibleCount) {
    return count > visibleCount
        ? `${count} results found. Showing ${visibleCount}; use Show More for additional listings.`
        : `${count} hospital ${count === 1 ? "listing" : "listings"} found. All available results are shown.`;
}

export function renderHospitalResults(root, hospitals, searchLocation, leaflet = globalThis.L, onVisibleChange = () => {}) {
    clearHospitalMap();
    root.replaceChildren();
    const unique = new Map();
    for (const hospital of hospitals) {
        const key = hospital.placeId || hospital.mapsUrl || `${hospital.name}@${hospital.latitude},${hospital.longitude}`;
        if (!unique.has(key)) unique.set(key, hospital);
    }
    const rows = [...unique.values()];
    if (searchLocation && rows.every(row => Number.isFinite(row.distanceKm))) {
        rows.sort((a, b) => a.distanceKm - b.distanceKm);
    }
    const mapElement = document.createElement("div");
    mapElement.className = "hospital-map hospital-interactive-map";
    mapElement.setAttribute("role", "region");
    mapElement.setAttribute("aria-label", "Map of hospital results");
    root.append(mapElement);
    const mapWarning = document.createElement("p");
    mapWarning.setAttribute("role", "status");
    mapWarning.hidden = true;
    mapWarning.textContent = "Some map tiles could not load. Listings and directions remain available below.";
    root.append(mapWarning);
    const attribution = document.createElement("p");
    attribution.className = "hospital-map-attribution";
    attribution.textContent = "Map data © OpenStreetMap contributors. Hospital details are supplied by the selected places provider.";
    root.append(attribution);
    const heading = document.createElement("h3");
    heading.textContent = `Hospital listings (${rows.length})`;
    root.append(heading);
    const list = document.createElement("div");
    list.className = "hospital-results-list";
    root.append(list);
    const end = document.createElement("p");
    end.className = "hospital-end";
    end.hidden = rows.length > 5;
    end.textContent = "End of available results.";
    const more = document.createElement("button");
    more.type = "button";
    more.className = "secondary-btn hospital-show-more";
    more.textContent = "Show More";
    more.hidden = rows.length <= 5;
    root.append(more, end);

    const markers = [];
    const cards = [];
    if (leaflet && rows.some(row => Number.isFinite(row.latitude) && Number.isFinite(row.longitude))) {
        activeMap = leaflet.map(mapElement, { scrollWheelZoom: false });
        leaflet.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
            maxZoom: 18, attribution: "© OpenStreetMap contributors"
        }).on("tileerror", () => { mapWarning.hidden = false; }).addTo(activeMap);
        const bounds = [];
        rows.forEach((row, index) => {
            if (!Number.isFinite(row.latitude) || !Number.isFinite(row.longitude)) return;
            const coords = [row.latitude, row.longitude];
            bounds.push(coords);
            const marker = leaflet.circleMarker(coords, { radius: 8, color: "#006d68", fillColor: "#00a19b", fillOpacity: 1 }).addTo(activeMap);
            const popup = document.createElement("strong"); popup.textContent = row.name;
            marker.bindPopup(popup);
            marker.on("click", () => selectResult(index, false));
            markers[index] = marker;
        });
        if (bounds.length === 1) activeMap.setView(bounds[0], 13);
        else activeMap.fitBounds(bounds, { padding: [25, 25], maxZoom: 13 });
        setTimeout(() => activeMap?.invalidateSize(), 0);
    } else {
        mapElement.textContent = "The map could not load. Hospital listings and directions are available below.";
    }

    function selectResult(index, focusMap = true) {
        if (index >= visibleCount) reveal(index + 1 - visibleCount);
        cards.forEach((card, i) => card.classList.toggle("hospital-selected", i === index));
        cards[index]?.scrollIntoView({ block: "nearest" });
        if (focusMap && markers[index] && activeMap) {
            activeMap.setView(markers[index].getLatLng(), Math.max(activeMap.getZoom(), 13));
            markers[index].openPopup();
        }
    }

    rows.forEach((hospital, index) => {
        const card = document.createElement("article");
        card.className = "hospital-result-card";
        card.tabIndex = 0;
        card.hidden = index >= 5;
        const name = document.createElement("h4"); name.textContent = hospital.name;
        const address = document.createElement("p"); address.textContent = hospital.address || "Address unavailable";
        card.append(name, address);
        if (hospital.facilityType) { const type = document.createElement("p"); type.textContent = hospital.facilityType; card.append(type); }
        if (Number.isFinite(hospital.distanceKm)) { const distance = document.createElement("p"); distance.textContent = `${hospital.distanceKm.toFixed(1)} km away (approximate)`; card.append(distance); }
        if (Number.isFinite(hospital.rating)) { const rating = document.createElement("p"); rating.textContent = `Rating ${hospital.rating.toFixed(1)} / 5`; card.append(rating); }
        if (typeof hospital.openNow === "boolean") { const hours = document.createElement("p"); hours.textContent = hospital.openNow ? "Open now" : "Closed now"; card.append(hours); }
        if (hospital.phone) { const phone = document.createElement("a"); phone.href = `tel:${String(hospital.phone).replace(/[^+\d]/g, "")}`; phone.textContent = `Call ${hospital.phone}`; card.append(phone); }
        const directions = document.createElement("a"); directions.href = buildHospitalDirectionsUrl(hospital);
        directions.target = "_blank"; directions.rel = "noopener noreferrer"; directions.textContent = "Get Directions";
        card.append(directions);
        card.addEventListener("click", event => { if (event.target.closest("a")) return; selectResult(index); });
        card.addEventListener("keydown", event => { if ((event.key === "Enter" || event.key === " ") && event.target === card) { event.preventDefault(); selectResult(index); } });
        list.append(card); cards[index] = card;
    });
    let visibleCount = Math.min(5, rows.length);
    function reveal(count = 5) {
        visibleCount = Math.min(rows.length, visibleCount + count);
        cards.forEach((card, index) => { card.hidden = index >= visibleCount; });
        more.hidden = visibleCount >= rows.length;
        end.hidden = visibleCount < rows.length;
        onVisibleChange(visibleCount);
    }
    more.addEventListener("click", () => reveal());
    return { count: rows.length, visibleCount: () => visibleCount };
}
