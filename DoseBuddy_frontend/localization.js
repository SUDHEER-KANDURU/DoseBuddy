import languages from "../shared/languages.json" with { type: "json" };
import english from "./locales/en.json" with { type: "json" };

const STORAGE_KEY = "dosebuddy_language";
const byCode = new Map(languages.map(language => [language.code, language]));
const packs = new Map([["en", english]]);
let activeCode = "en";
let changeNumber = 0;

export { languages };
export function normalizeLanguage(value) {
    const code = String(value || "en").toLowerCase().split("-")[0];
    return byCode.has(code) ? code : "en";
}
export function getLanguage() { return activeCode; }
export function getLanguageInfo(code = activeCode) { return byCode.get(normalizeLanguage(code)); }

function lookup(pack, key) {
    return key.split(".").reduce((value, part) => value && typeof value === "object" ? value[part] : undefined, pack);
}

export function translate(key, params = {}) {
    const preferred = lookup(packs.get(activeCode), key);
    const fallback = lookup(english, key);
    let value = preferred ?? fallback;
    if (value && typeof value === "object" && "other" in value) {
        const count = Number(params.count);
        const category = Number.isFinite(count)
            ? new Intl.PluralRules(getLanguageInfo().locale).select(count) : "other";
        value = value[category] ?? value.other;
    }
    if (typeof value !== "string") {
        if (globalThis.__DOSEBUDDY_I18N_DEBUG__) console.warn("Missing translation key", key);
        return key;
    }
    return value.replace(/\{([a-zA-Z][a-zA-Z0-9]*)\}/g, (match, name) =>
        Object.hasOwn(params, name) ? String(params[name]) : match);
}

export function formatDate(value, options = { dateStyle: "medium" }) {
    return new Intl.DateTimeFormat(getLanguageInfo().locale, options).format(value);
}
export function formatNumber(value, options = {}) {
    return new Intl.NumberFormat(getLanguageInfo().locale, options).format(value);
}
export function formatCurrency(value, currency = "INR") {
    return formatNumber(value, { style: "currency", currency });
}
export function formatMeasurement(value, unit) {
    return formatNumber(value, { style: "unit", unit, unitDisplay: "short" });
}

export function localizeStatic(root = document) {
    root.querySelectorAll("[data-i18n]").forEach(element => {
        const key = element.dataset.i18n;
        if (key) element.textContent = translate(key);
    });
    root.querySelectorAll("[data-i18n-placeholder]").forEach(element => {
        element.placeholder = translate(element.dataset.i18nPlaceholder);
    });
    root.querySelectorAll("[data-i18n-text-node]").forEach(element => {
        const node = [...element.childNodes].reverse().find(child => child.nodeType === 3 && child.textContent.trim());
        if (node) node.textContent = ` ${translate(element.dataset.i18nTextNode)} `;
    });
    root.querySelectorAll("[data-i18n-aria-label]").forEach(element => {
        element.setAttribute("aria-label", translate(element.dataset.i18nAriaLabel));
    });
}

// Diagnostics only: return element locations, never user text or attribute values.
// This complements the source audit when checking a rendered screen.
export function auditRenderedLocalization(root = document) {
    const selectors = 'h1,h2,h3,h4,button,label,th,option,.card-subtitle,.stat-label';
    const candidates = [...root.querySelectorAll(selectors)].filter(element => {
        if (element.closest('[hidden],[aria-hidden="true"],svg,[data-i18n],[data-i18n-text-node]')) return false;
        if (element.children.length && [...element.children].some(child => child.matches?.('[data-i18n],[data-i18n-text-node]'))) return false;
        return [...element.childNodes].some(node => node.nodeType === 3 && /[A-Za-z]{2}/.test(node.textContent || ''));
    });
    return candidates.map(element => ({ tag: element.tagName.toLowerCase(), id: element.id || null,
        className: typeof element.className === 'string' ? element.className.slice(0, 100) : '' }));
}

export async function setLanguage(requested, { persist = true, loader } = {}) {
    const code = normalizeLanguage(requested);
    const number = ++changeNumber;
    if (!packs.has(code)) {
        try {
            const pack = loader ? await loader(code) : await fetch(`locales/${code}.json`).then(response => {
                if (!response.ok) throw new Error("Language pack unavailable");
                return response.json();
            });
            if (!pack || typeof pack !== "object" || Array.isArray(pack)) throw new Error("Invalid language pack");
            packs.set(code, pack);
        } catch {
            // An unavailable pack never blocks the English interface.
            packs.set(code, {});
        }
    }
    if (number !== changeNumber) return activeCode;
    activeCode = code;
    if (persist) {
        try { localStorage.setItem(STORAGE_KEY, code); } catch { /* Private mode can block storage. */ }
    }
    if (typeof document !== "undefined") {
        const language = getLanguageInfo(code);
        document.documentElement.lang = language.locale;
        document.documentElement.dir = language.direction;
        localizeStatic();
        document.dispatchEvent(new CustomEvent("dosebuddy:languagechange", { detail: { code } }));
    }
    return code;
}

export function initialLanguage() {
    try { return normalizeLanguage(localStorage.getItem(STORAGE_KEY)); }
    catch { return "en"; }
}
