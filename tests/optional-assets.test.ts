import test from "node:test";
import assert from "node:assert/strict";
import { ensurePdfTools, ensureLeaflet, ensureCharts } from "../DoseBuddy_frontend/optional-assets.js";

test("PDF tools load on demand once, in dependency order", async () => {
  const loaded: string[] = [];
  const previousWindow = globalThis.window;
  const previousDocument = globalThis.document;
  const fakeWindow: any = {};
  (globalThis as any).window = fakeWindow;
  (globalThis as any).document = {
    createElement: () => ({ src: "", onload: null, onerror: null, remove() {} }),
    head: { appendChild(script: any) {
      loaded.push(script.src);
      queueMicrotask(() => {
        if (script.src.includes("jspdf.umd")) fakeWindow.jspdf = {jsPDF: {API: {}}};
        else fakeWindow.jspdf.jsPDF.API.autoTable = () => {};
        script.onload();
      });
    } }
  } as any;
  try {
    await Promise.all([ensurePdfTools(), ensurePdfTools()]);
    await ensurePdfTools();
    assert.equal(loaded.length, 2);
    assert.match(loaded[0], /jspdf\.umd/);
    assert.match(loaded[1], /jspdf\.plugin\.autotable/);
  } finally {
    (globalThis as any).window = previousWindow;
    (globalThis as any).document = previousDocument;
  }
});

test("the hospital map script loads only when requested", async () => {
  const previousWindow = globalThis.window;
  const previousDocument = globalThis.document;
  const fakeWindow: any = {};
  const loaded: string[] = [];
  (globalThis as any).window = fakeWindow;
  (globalThis as any).document = {
    createElement: () => ({ src: "", onload: null, onerror: null, remove() {} }),
    head: { appendChild(asset: any) {
      loaded.push(asset.href || asset.src);
      queueMicrotask(() => {
        if (asset.src) fakeWindow.L = {map() {}};
        asset.onload();
      });
    } }
  } as any;
  try {
    const leaflet = await ensureLeaflet();
    assert.equal(leaflet, fakeWindow.L);
    await ensureLeaflet();
    assert.deepEqual(loaded, ["vendor/leaflet/leaflet.css", "vendor/leaflet/leaflet.js"]);
  } finally {
    (globalThis as any).window = previousWindow;
    (globalThis as any).document = previousDocument;
  }
});

test("an onload without an initialized map can be retried", async () => {
  const previousWindow = globalThis.window;
  const previousDocument = globalThis.document;
  const fakeWindow: any = {};
  let appends = 0;
  (globalThis as any).window = fakeWindow;
  (globalThis as any).document = {
    createElement: () => ({ src: "", onload: null, onerror: null, remove() {} }),
    head: { appendChild(asset: any) {
      if (asset.src) appends++;
      queueMicrotask(() => {
        if (appends === 2) fakeWindow.L = { map() {} };
        asset.onload();
      });
    } }
  } as any;
  try {
    await assert.rejects(ensureLeaflet(), /could not load/);
    assert.equal(await ensureLeaflet(), fakeWindow.L);
    assert.equal(appends, 2);
  } finally {
    (globalThis as any).window = previousWindow;
    (globalThis as any).document = previousDocument;
  }
});

test("chart code loads only when a chart is requested and is reused", async () => {
  const previousWindow = globalThis.window;
  const previousDocument = globalThis.document;
  const fakeWindow: any = {};
  const loaded: string[] = [];
  (globalThis as any).window = fakeWindow;
  (globalThis as any).document = {
    createElement: () => ({ src: "", onload: null, onerror: null, remove() {} }),
    head: { appendChild(script: any) {
      loaded.push(script.src);
      queueMicrotask(() => { fakeWindow.Chart = { getChart() {} }; script.onload(); });
    } }
  } as any;
  try {
    assert.equal(loaded.length, 0);
    await Promise.all([ensureCharts(), ensureCharts()]);
    await ensureCharts();
    assert.equal(loaded.length, 1);
    assert.match(loaded[0], /chart\.js/);
  } finally {
    (globalThis as any).window = previousWindow;
    (globalThis as any).document = previousDocument;
  }
});
