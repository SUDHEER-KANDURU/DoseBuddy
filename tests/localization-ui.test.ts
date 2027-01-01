import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import languages from '../shared/languages.json' with { type: 'json' };

const app = readFileSync(new URL('../DoseBuddy_frontend/app.js', import.meta.url), 'utf8');
const html = readFileSync(new URL('../DoseBuddy_frontend/index.html', import.meta.url), 'utf8');
const start = app.indexOf('function setupLanguageControls()');
const end = app.indexOf('function profileFormIsDirty()', start);
assert.ok(start > 0 && end > start);

test('signup language control and mode-specific Google wording use translation keys', () => {
  const signup = html.slice(html.indexOf('id="signup-step-1"'), html.indexOf('id="signup-step-2"'));
  const login = html.slice(html.indexOf('<form id="login-form"'), html.indexOf('<form id="otp-verify-form"'));
  const profile = html.slice(html.indexOf('id="modal-profile"'), html.indexOf('id="modal-care-safety"'));
  assert.match(signup, /<select id="auth-language"[^>]*aria-describedby="signup-language-help"/);
  assert.doesNotMatch(login, /id="auth-language"/);
  assert.equal((html.match(/id="auth-language"/g) || []).length, 1);
  assert.match(profile, /id="profile-preferences-title"[\s\S]*id="language-select"/);
  assert.match(profile, /<label for="language-select"/);
  assert.equal((app.match(/language: getLanguage\(\)/g) || []).length, 2, 'manual and Google account creation both include the selection');
  assert.match(app, /dataset\.i18n = "auth\.googleSignUp"/);
  assert.match(app, /dataset\.i18n = "auth\.google"/);
});

function fixture(syncAvailable: boolean, saveResponse = { status: 503, ok: false, json: async () => ({ code: 'LANGUAGE_MIGRATION_REQUIRED' }) }) {
  let language = 'en';
  let writes = 0;
  let network = 0;
  const controls = new Map<string, any>();
  for (const id of ['auth-language', 'language-select', 'language-search', 'language-save-status']) {
    controls.set(id, {
      value: '', textContent: '', disabled: false, handlers: {} as Record<string, Function>,
      replaceChildren(...options: any[]) { this.options = options; },
      addEventListener(name: string, handler: Function) { this.handlers[name] = handler; }
    });
  }
  const user = { id: 7, language: 'en', languageSyncAvailable: syncAvailable };
  const context: any = {
    document: { getElementById: (id: string) => controls.get(id), addEventListener() {} },
    Option: class { constructor(label: string, value: string) { this.label = label; this.value = value; } },
    languages, currentUser: user, API_BASE: '/api', LS_CURRENT_USER_KEY: 'user', _profileFetchedAt: 0,
    languagePreferenceRevision: 0,
    getLanguage: () => language,
    setLanguage: async (code: string) => { language = code; return code; },
    translate: (key: string) => key,
    saveToLS: () => { writes++; },
    authFetch: async () => { network++; return saveResponse; }
  };
  runInNewContext(`${app.slice(start, end)}; setupLanguageControls();`, context);
  return { controls, user, get language() { return language; }, get writes() { return writes; }, get network() { return network; } };
}

test('selectors offer the ten selected languages while preserving pending registry entries', () => {
  const ui = fixture(true);
  const expected = ['en', 'bn', 'gu', 'hi', 'kn', 'ml', 'mr', 'ta', 'te', 'ur'];
  assert.deepEqual(ui.controls.get('auth-language').options.map((option: any) => option.value), expected);
  assert.deepEqual(ui.controls.get('language-select').options.map((option: any) => option.value), expected);
  assert.equal(languages.length, 23);
});

test('without the migration, language selection stays on this device and does not attempt a write', async () => {
  const ui = fixture(false);
  const select = ui.controls.get('language-select');
  select.value = 'ta';
  await select.handlers.change();
  assert.equal(ui.language, 'ta');
  assert.equal(ui.user.language, 'ta');
  assert.equal(ui.writes, 1);
  assert.equal(ui.network, 0);
  assert.equal(ui.controls.get('language-save-status').textContent, 'profile.deviceOnly');
});

test('a confirmed account update saves the selected language', async () => {
  const ui = fixture(true, { status: 200, ok: true, json: async () => ({ language: 'hi' }) });
  const select = ui.controls.get('language-select');
  select.value = 'hi';
  await select.handlers.change();
  assert.equal(ui.language, 'hi');
  assert.equal(ui.user.language, 'hi');
  assert.equal(ui.writes, 1);
  assert.equal(ui.controls.get('language-save-status').textContent, 'profile.languageSaved');
});

test('a failed account update restores the previous language and never claims success', async () => {
  const ui = fixture(true, { status: 500, ok: false, json: async () => ({}) });
  const select = ui.controls.get('language-select');
  select.value = 'hi';
  await select.handlers.change();
  assert.equal(ui.language, 'en');
  assert.equal(ui.user.language, 'en');
  assert.equal(ui.writes, 0);
  assert.equal(select.disabled, false);
  assert.equal(ui.controls.get('language-save-status').textContent, 'profile.languageSaveFailed');
});

test('a temporary 503 does not claim the account migration is missing', async () => {
  const ui = fixture(true, { status: 503, ok: false, json: async () => ({ code: 'SERVICE_UNAVAILABLE' }) });
  const select = ui.controls.get('language-select');
  select.value = 'hi';
  await select.handlers.change();
  assert.equal(ui.language, 'en');
  assert.equal(ui.user.languageSyncAvailable, true);
  assert.equal(ui.writes, 0);
  assert.equal(ui.controls.get('language-save-status').textContent, 'profile.languageSaveFailed');
});

test('a rolling migration response keeps the choice locally and marks account sync unavailable', async () => {
  const ui = fixture(true);
  const select = ui.controls.get('language-select');
  select.value = 'te';
  await select.handlers.change();
  assert.equal(ui.language, 'te');
  assert.equal(ui.user.language, 'te');
  assert.equal(ui.user.languageSyncAvailable, false);
  assert.equal(ui.network, 1);
  assert.equal(select.disabled, false);
});
