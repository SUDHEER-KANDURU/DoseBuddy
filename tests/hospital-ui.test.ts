import test from "node:test";
import assert from "node:assert/strict";
import { clearHospitalMap, hospitalResultsSummary, renderHospitalResults } from "../DoseBuddy_frontend/hospital-ui.js";

test("hospital result copy matches the visible pagination controls", () => {
  assert.equal(hospitalResultsSummary(1, 1), "1 hospital listing found. All available results are shown.");
  assert.equal(hospitalResultsSummary(5, 5), "5 hospital listings found. All available results are shown.");
  assert.match(hospitalResultsSummary(12, 5), /Show More/);
});

class ElementStub {
  children: ElementStub[] = [];
  hidden = false;
  textContent = "";
  href = "";
  className = "";
  classes = new Set<string>();
  listeners = new Map<string, (event: any) => void>();
  classList = { toggle: (name: string, on: boolean) => on ? this.classes.add(name) : this.classes.delete(name) };
  append(...nodes: ElementStub[]) { this.children.push(...nodes); }
  replaceChildren(...nodes: ElementStub[]) { this.children = [...nodes]; }
  setAttribute() {}
  addEventListener(type: string, listener: (event: any) => void) { this.listeners.set(type, listener); }
  click() { this.listeners.get("click")?.({ target: { closest: () => null } }); }
  scrollIntoView() {}
}

test("hospital results reveal five at a time and synchronize marker/card selection", () => {
  const priorDocument = globalThis.document;
  (globalThis as any).document = { createElement: () => new ElementStub() };
  const maps: any[] = [], markers: any[] = [];
  const leaflet: any = {
    map: () => {
      const map = { removed: false, remove() { this.removed = true; }, setView() {}, fitBounds() {}, invalidateSize() {}, getZoom: () => 12 };
      maps.push(map); return map;
    },
    tileLayer: () => ({ on() { return this; }, addTo() {} }),
    circleMarker: (coords: number[]) => {
      const marker = { coords, handler: null as null | (() => void), addTo() { return this; }, bindPopup() {}, on(_name: string, handler: () => void) { this.handler = handler; }, getLatLng: () => coords, openPopup() {} };
      markers.push(marker); return marker;
    }
  };
  try {
    const root = new ElementStub();
    const rows = Array.from({ length: 12 }, (_, i) => ({ placeId: `ChIJ${String(i).padStart(10, "0")}`, name: `Hospital ${i}`, address: `Street ${i}`, latitude: 13 + i / 100, longitude: 79 + i / 100, distanceKm: i + 1 }));
    rows.push({ ...rows[0] });
    const visibility: number[] = [];
    const result = renderHospitalResults(root, rows, { latitude: 13, longitude: 79 }, leaflet, count => visibility.push(count));
    const cards = root.children[4].children;
    const more = root.children[5];
    assert.equal(result.count, 12);
    assert.equal(cards.filter(card => !card.hidden).length, 5);
    assert.equal(markers.length, 12);
    more.click();
    assert.equal(cards.filter(card => !card.hidden).length, 10);
    assert.deepEqual(visibility, [10]);
    markers[11].handler?.();
    assert.equal(cards.filter(card => !card.hidden).length, 12);
    assert.equal(cards[11].classes.has("hospital-selected"), true);
    assert.equal(more.hidden, true);
    renderHospitalResults(root, rows.slice(0, 1), { latitude: 13, longitude: 79 }, leaflet);
    assert.equal(maps[0].removed, true);
  } finally {
    clearHospitalMap();
    (globalThis as any).document = priorDocument;
  }
});
