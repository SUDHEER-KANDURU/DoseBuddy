import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = fileURLToPath(new URL('../', import.meta.url));
const frontend = path.join(root, 'DoseBuddy_frontend');
const languages = JSON.parse(readFileSync(path.join(root, 'shared/languages.json'), 'utf8'));
const readPack = code => JSON.parse(readFileSync(path.join(frontend, 'locales', `${code}.json`), 'utf8'));
const isPlural = value => value && typeof value === 'object' && !Array.isArray(value) &&
  'other' in value && Object.keys(value).every(key => ['zero', 'one', 'two', 'few', 'many', 'other'].includes(key));
const flatten = (object, prefix = '') => Object.fromEntries(Object.entries(object).flatMap(([name, value]) => {
  const key = prefix ? `${prefix}.${name}` : name;
  return typeof value === 'string' || isPlural(value)
    ? [[key, value]] : Object.entries(flatten(value, key));
}));
const placeholders = value => [...new Set(String(value).match(/\{[a-zA-Z][a-zA-Z0-9]*\}/g) || [])].sort();

if (new Set(languages.map(language => language.code)).size !== languages.length)
  throw new Error('Duplicate language codes');
const english = flatten(readPack('en'));
const keys = Object.keys(english);
const requiredDraftServerKeys = [
  'notifications.waterTitle', 'notifications.waterBody',
  'caregiverNotifications.updateTitle', 'caregiverNotifications.updateBody',
  'email.otpSubjectVerify', 'email.otpSubjectReset', 'email.otpIntro',
  'email.otpRegister', 'email.otpVerify', 'email.otpReset', 'email.otpExpiry'
];
for (const key of requiredDraftServerKeys) if (!(key in english)) throw new Error(`Missing English server key ${key}`);
const html = readFileSync(path.join(frontend, 'index.html'), 'utf8');
for (const [, key] of html.matchAll(/data-i18n(?:-text-node|-placeholder|-aria-label)?="([^"]+)"/g)) {
  if (!(key in english)) throw new Error(`HTML references missing English key ${key}`);
}
const report = languages.map(language => {
  const pack = flatten(readPack(language.code));
  if (language.status !== 'pending') {
    for (const key of requiredDraftServerKeys)
      if (!(key in pack)) throw new Error(`${language.code}: missing server message ${key}`);
  }
  for (const [key, value] of Object.entries(pack)) {
    if (!(key in english)) throw new Error(`${language.code}: unknown key ${key}`);
    const source = english[key];
    const sourceParts = typeof source === 'string' ? [source] : Object.values(source);
    const parts = typeof value === 'string' ? [value] : Object.values(value);
    if (parts.some(part => typeof part !== 'string' || !part.trim()))
      throw new Error(`${language.code}: empty or invalid translation at ${key}`);
    if (typeof source !== typeof value || parts.length !== sourceParts.length)
      throw new Error(`${language.code}: plural shape mismatch at ${key}`);
    for (let index = 0; index < parts.length; index++) {
      if (JSON.stringify(placeholders(parts[index])) !== JSON.stringify(placeholders(sourceParts[index])))
        throw new Error(`${language.code}: interpolation mismatch at ${key}`);
    }
  }
  const translatedKeys = Object.keys(pack).length;
  if (language.status === 'complete' && translatedKeys !== keys.length)
    throw new Error(`${language.code}: a complete language pack has ${keys.length - translatedKeys} missing keys`);
  return {
    code: language.code, name: language.name, status: language.status || 'draft',
    totalKeys: keys.length, translatedKeys, missingKeys: keys.length - translatedKeys,
    fallbackKeys: keys.length - translatedKeys,
    machineDraftKeys: language.code === 'en' ? 0 : translatedKeys,
    humanReviewedKeys: 0,
    clinicalReview: language.code === 'en'
      ? { status: 'source', reviewer: null, approvedAt: null, revision: 1 }
      : { status: 'awaiting_review', reviewer: null, approvedAt: null, revision: 1 },
    catalogueCoveragePercent: Math.round(100 * translatedKeys / keys.length * 10) / 10,
    applicationCoverage: 'not measured; most interface strings are not yet catalogued'
  };
});
console.table(report.map(({ code, translatedKeys, totalKeys, fallbackKeys, catalogueCoveragePercent }) =>
  ({ code, translatedKeys, totalKeys, fallbackKeys, catalogueCoveragePercent })));
if (process.argv.includes('--write')) {
  const output = path.join(root, 'docs/localization-coverage.json');
  writeFileSync(output, JSON.stringify(report, null, 2) + '\n');
  console.log(`Wrote ${output}`);
}
