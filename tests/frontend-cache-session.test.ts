import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';

test('an old account response cannot reach a screen or repopulate the next account cache', async () => {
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
  await assert.rejects(oldRequest, /superseded by newer account/);
  assert.equal((await newRequest).account, 'new');
  assert.equal((await context.cached('/api/health-reports')).account, 'new');
  assert.equal(requests, 2);
});

test('an invalidated in-flight read cannot return stale health data after a write', async () => {
  const source = await readFile(new URL('../DoseBuddy_frontend/app.js', import.meta.url), 'utf8');
  const start = source.indexOf('const _jsonCache = new Map()');
  const end = source.indexOf('/** Called when refresh token is expired', start);
  let finishOld!: (value: unknown) => void;
  let reads = 0;
  const context: any = { authFetch: () => {
    reads++;
    return reads === 1
      ? new Promise(resolve => { finishOld = resolve; })
      : Promise.resolve({ ok: true, status: 200, json: async () => ({ status: 'TAKEN' }) });
  } };
  runInNewContext(`${source.slice(start, end)}
    globalThis.cached = fetchJsonCached; globalThis.invalidate = invalidateDataCache;`, context);
  const oldRequest = context.cached('/api/logs/today/1');
  context.invalidate('/logs/today/');
  const newRequest = context.cached('/api/logs/today/1');
  finishOld({ ok: true, status: 200, json: async () => ({ status: 'PENDING' }) });
  await assert.rejects(oldRequest, /superseded by newer account or data/);
  assert.equal((await newRequest).status, 'TAKEN');
  assert.equal((await context.cached('/api/logs/today/1')).status, 'TAKEN');
  assert.equal(reads, 2);
});

test('a late BMI response from a signed-out account does not update the next account view', async () => {
  const source = await readFile(new URL('../DoseBuddy_frontend/app.js', import.meta.url), 'utf8');
  const start = source.indexOf('async function loadLatestBmi()');
  const end = source.indexOf('function displayBmiResult(', start);
  let finish!: (value: unknown) => void;
  const rendered: unknown[] = [];
  const context: any = {
    currentUser: { id: 1 }, API_BASE: '/api',
    fetchJsonCached: () => new Promise(resolve => { finish = resolve; }),
    document: { getElementById: () => ({ value: '' }) },
    displayBmiResult: (value: unknown) => rendered.push(value),
    displayHealthInsights: (value: unknown) => rendered.push(value),
    displayBmiResultView: (value: unknown) => rendered.push(value),
    displayHealthInsightsView: (value: unknown) => rendered.push(value)
  };
  runInNewContext(`${source.slice(start, end)} globalThis.load = loadLatestBmi;`, context);
  const loading = context.load();
  context.currentUser = { id: 2 };
  finish({ height: 170, weight: 70 });
  await loading;
  assert.equal(rendered.length, 0);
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

test('a caregiver read that finishes JSON parsing after sign-out cannot return patient data', async () => {
  const source = await readFile(new URL('../DoseBuddy_frontend/app.js', import.meta.url), 'utf8');
  const start = source.indexOf('const _jsonCache = new Map()');
  const end = source.indexOf('/** Called when refresh token is expired', start);
  let finish!: (value: unknown) => void;
  let beganJson!: () => void;
  const jsonStarted = new Promise<void>(resolve => { beganJson = resolve; });
  const context: any = { authFetch: async () => ({ ok: true, json: () => {
    beganJson();
    return new Promise(resolve => { finish = resolve; });
  } }) };
  runInNewContext(`${source.slice(start, end)} globalThis.fresh = fetchJsonFresh;
    globalThis.changeAccount = clearCachedUserData;`, context);
  const oldRead = context.fresh('/api/medications/today/1');
  await jsonStarted;
  context.changeAccount();
  finish([{ id: 7, name: 'Synthetic patient medicine' }]);
  await assert.rejects(oldRead, /superseded by newer account/);
});
