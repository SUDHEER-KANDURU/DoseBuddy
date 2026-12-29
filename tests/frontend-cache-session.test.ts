import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';

test('an old account response cannot repopulate the next account cache', async () => {
  const source = await readFile(new URL('../DoseBuddy_frontend/app.js', import.meta.url), 'utf8');
  const start = source.indexOf('const _jsonCache = new Map()');
  const end = source.indexOf('/** Called when refresh token is expired', start);
  assert.ok(start >= 0 && end > start);
  let finishOld!: (value: unknown) => void;
  let requests = 0;
  const context: any = {
    authFetch: () => {
      requests++;
      return requests === 1
        ? new Promise(resolve => { finishOld = resolve; })
        : Promise.resolve({ ok: true, status: 200, json: async () => ({ account: 'new' }) });
    }
  };
  runInNewContext(`${source.slice(start, end)}
    globalThis.cached = fetchJsonCached; globalThis.changeAccount = clearCachedUserData;`, context);
  const oldRequest = context.cached('/api/health-reports');
  context.changeAccount();
  const newRequest = context.cached('/api/health-reports');
  finishOld({ ok: true, status: 200, json: async () => ({ account: 'old' }) });
  assert.equal((await oldRequest).account, 'old');
  assert.equal((await newRequest).account, 'new');
  assert.equal((await context.cached('/api/health-reports')).account, 'new');
  assert.equal(requests, 2);
});

test('caregiver fresh reads see a patient deletion on the next visit', async () => {
  const source = await readFile(new URL('../DoseBuddy_frontend/app.js', import.meta.url), 'utf8');
  const start = source.indexOf('const _jsonCache = new Map()');
  const end = source.indexOf('/** Called when refresh token is expired', start);
  let medicineRows = [{ id: 7, name: 'Synthetic medicine' }];
  let reads = 0;
  const context: any = { authFetch: async () => {
    reads++;
    return { ok: true, json: async () => medicineRows.slice() };
  } };
  runInNewContext(`${source.slice(start, end)} globalThis.fresh = fetchJsonFresh;`, context);
  assert.equal((await context.fresh('/api/medications/today/42')).length, 1);
  medicineRows = [];
  assert.equal((await context.fresh('/api/medications/today/42')).length, 0);
  assert.equal(reads, 2, 'returning to the caregiver dashboard reads current patient state');
});
