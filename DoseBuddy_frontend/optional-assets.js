const pendingScripts = new Map();
const pendingStyles = new Map();

function loadStylesheet(href) {
    if (pendingStyles.has(href)) return pendingStyles.get(href);
    const promise = new Promise((resolve, reject) => {
        const link = document.createElement("link");
        link.rel = "stylesheet";
        link.href = href;
        link.onload = resolve;
        link.onerror = () => {
            link.remove();
            reject(new Error("An optional stylesheet could not load. Please try again."));
        };
        document.head.appendChild(link);
    });
    pendingStyles.set(href, promise);
    promise.catch(() => pendingStyles.delete(href));
    return promise;
}

function loadScript(src) {
    if (pendingScripts.has(src)) return pendingScripts.get(src);
    const promise = new Promise((resolve, reject) => {
        const script = document.createElement("script");
        script.src = src;
        script.async = true;
        script.onload = () => resolve();
        script.onerror = () => {
            script.remove();
            reject(new Error("An optional feature could not load. Please try again."));
        };
        document.head.appendChild(script);
    });
    pendingScripts.set(src, promise);
    // Dedupe only while loading. A script may fire onload without installing
    // its expected global; callers must be able to retry that case.
    promise.then(() => pendingScripts.delete(src), () => pendingScripts.delete(src));
    return promise;
}

export async function ensurePdfTools() {
    const pdfSrc = "https://cdn.jsdelivr.net/npm/jspdf@2.5.1/dist/jspdf.umd.min.js";
    const tableSrc = "https://cdn.jsdelivr.net/npm/jspdf-autotable@3.8.2/dist/jspdf.plugin.autotable.min.js";
    if (!window.jspdf?.jsPDF) {
        await loadScript(pdfSrc);
    }
    if (!window.jspdf?.jsPDF) {
        pendingScripts.delete(pdfSrc);
        throw new Error("PDF tools could not start. Please try again.");
    }
    if (!window.jspdf?.jsPDF?.API?.autoTable) {
        await loadScript(tableSrc);
    }
    if (!window.jspdf?.jsPDF?.API?.autoTable) {
        pendingScripts.delete(tableSrc);
        throw new Error("PDF tools could not start. Please try again.");
    }
}

export async function ensureLeaflet() {
    await loadStylesheet("vendor/leaflet/leaflet.css");
    if (window.L?.map) return window.L;
    const leafletSrc = "vendor/leaflet/leaflet.js";
    await loadScript(leafletSrc);
    if (!window.L?.map) {
        pendingScripts.delete(leafletSrc);
        throw new Error("The map could not load.");
    }
    return window.L;
}

export async function ensureCharts() {
    if (window.Chart?.getChart) return window.Chart;
    const src = "https://cdn.jsdelivr.net/npm/chart.js@4.6.4/dist/chart.umd.min.js";
    await loadScript(src);
    if (!window.Chart?.getChart) {
        pendingScripts.delete(src);
        throw new Error("Charts could not load. Please try again.");
    }
    return window.Chart;
}
