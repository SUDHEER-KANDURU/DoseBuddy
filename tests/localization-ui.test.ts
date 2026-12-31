import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import languages from '../shared/languages.json' with { type: 'json' };

const app = readFileSync(new URL('../DoseBuddy_frontend/app.js', import.meta.url), 'utf8');
const start = app.indexOf('function setupLanguageControls()');
const end = app.indexOf('function profileFormIsDirty()', start);
assert.ok(start > 0 && end > start);

function fixture(syncAvailable: boolean) {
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
    getLanguage: () => language,
    setLanguage: async (code: string) => { language = code; return code; },
    translate: (key: string) => key,
    saveToLS: () => { writes++; },
    authFetch: async () => { network++; return { status: 503, ok: false, json: async () => ({ message: 'Migration needed' }) }; }
  };
  runInNewContext(`${app.slice(start, end)}; setupLanguageControls();`, context);
  return { controls, user, get language() { return language; }, get writes() { return writes; }, get network() { return network; } };
}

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
