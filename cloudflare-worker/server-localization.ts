import languages from "../shared/languages.json" with { type: "json" };
import en from "../DoseBuddy_frontend/locales/en.json" with { type: "json" };
import bn from "../DoseBuddy_frontend/locales/bn.json" with { type: "json" };
import gu from "../DoseBuddy_frontend/locales/gu.json" with { type: "json" };
import hi from "../DoseBuddy_frontend/locales/hi.json" with { type: "json" };
import kn from "../DoseBuddy_frontend/locales/kn.json" with { type: "json" };
import ml from "../DoseBuddy_frontend/locales/ml.json" with { type: "json" };
import mr from "../DoseBuddy_frontend/locales/mr.json" with { type: "json" };
import ta from "../DoseBuddy_frontend/locales/ta.json" with { type: "json" };
import te from "../DoseBuddy_frontend/locales/te.json" with { type: "json" };
import ur from "../DoseBuddy_frontend/locales/ur.json" with { type: "json" };

const packs: Record<string, unknown> = { en, bn, gu, hi, kn, ml, mr, ta, te, ur };
const selected = new Set(languages.filter(language => language.status !== "pending").map(language => language.code));

function lookup(pack: unknown, key: string): unknown {
  return key.split(".").reduce<unknown>((value, part) =>
    value && typeof value === "object" ? (value as Record<string, unknown>)[part] : undefined, pack);
}

/** A saved pending or unknown language remains untouched in the account; its server copy uses English. */
export function serverLanguage(value: unknown): string {
  return typeof value === "string" && selected.has(value) ? value : "en";
}

export function serverText(key: string, language: unknown, params: Record<string, string | number> = {}): string {
  const value = lookup(packs[serverLanguage(language)], key) ?? lookup(en, key);
  if (typeof value !== "string") throw new Error(`Missing server translation: ${key}`);
  return value.replace(/\{([a-zA-Z][a-zA-Z0-9]*)\}/g, (match, name) =>
    Object.hasOwn(params, name) ? String(params[name]) : match);
}
