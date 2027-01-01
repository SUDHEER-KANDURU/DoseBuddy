import assert from 'node:assert/strict';
import test from 'node:test';
import languages from '../shared/languages.json' with { type: 'json' };
import { formatCurrency, formatDate, formatMeasurement, formatNumber, getLanguage, getLanguageInfo, initialLanguage, normalizeLanguage, setLanguage, translate } from '../DoseBuddy_frontend/localization.js';

test('the scheduled-language registry uses native labels and RTL where needed', () => {
  assert.equal(languages.length, 23);
  assert.deepEqual(languages.map(language => language.code), ['en', 'as', 'bn', 'brx', 'doi', 'gu', 'hi', 'kn', 'kok', 'ks', 'mai', 'ml', 'mni', 'mr', 'ne', 'or', 'pa', 'sa', 'sat', 'sd', 'ta', 'te', 'ur']);
  assert.equal(getLanguageInfo('te').nativeName, 'తెలుగు');
  assert.equal(getLanguageInfo('ur').direction, 'rtl');
  assert.equal(getLanguageInfo('ks').direction, 'rtl');
  assert.equal(getLanguageInfo('sd').direction, 'rtl');
  assert.equal(getLanguageInfo('ta').direction, 'ltr');
  assert.equal(normalizeLanguage('unsupported'), 'en');
});

test('English fallback, interpolation and pluralization are safe', async () => {
  await setLanguage('te', { persist: false, loader: async () => ({}) });
  assert.equal(translate('profile.language'), 'Language');
  assert.equal(translate('common.items', { count: 1 }), '1 item');
  assert.equal(translate('common.items', { count: 2 }), '2 items');
  assert.equal(translate('missing.key'), 'missing.key');
  await setLanguage('en', { persist: false });
});

test('locale formatting changes presentation without changing stored values', async () => {
  const timestamp = new Date('2026-12-30T09:00:00.000Z');
  const original = timestamp.toISOString();
  await setLanguage('hi', { persist: false, loader: async () => ({}) });
  assert.ok(formatDate(timestamp));
  assert.ok(formatNumber(1200));
  assert.ok(formatCurrency(200));
  assert.ok(formatMeasurement(250, 'milliliter'));
  assert.equal(timestamp.toISOString(), original);
  assert.equal(getLanguage(), 'hi');
  await setLanguage('en', { persist: false });
});

test('the unauthenticated choice survives refresh and rejects unknown stored codes', async () => {
  const values = new Map<string, string>();
  const priorStorage = globalThis.localStorage;
  globalThis.localStorage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); }
  } as Storage;
  try {
    await setLanguage('ur', { loader: async () => ({}) });
    assert.equal(initialLanguage(), 'ur');
    values.set('dosebuddy_language', 'unknown');
    assert.equal(initialLanguage(), 'en');
  } finally {
    globalThis.localStorage = priorStorage;
    await setLanguage('en', { persist: false });
  }
});
