import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

function extractFunction(source: string, signature: string): string {
  const start = source.indexOf(signature);
  assert.ok(start >= 0, `Missing ${signature}`);
  const open = source.indexOf('{', start);
  let depth = 0;
  for (let i = open; i < source.length; i++) {
    if (source[i] === '{') depth++;
    else if (source[i] === '}' && --depth === 0) return source.slice(start, i + 1);
  }
  throw new Error(`Unbalanced ${signature}`);
}

test('repeated dashboard renders do not repeat the same missed-dose batch write', async () => {
  const source = await readFile(new URL('../DoseBuddy_frontend/app.js', import.meta.url), 'utf8');
  const fn = extractFunction(source, 'async function logMissedDoseActivities(');
  const posts: any[] = [];
  const run = new Function('authFetch', 'reminderInstant', 'getDoseStatus', 'API_BASE', 'console',
    `let currentUser={id:7,role:'PATIENT'};
     let _isLogMissedDoseInFlight=false;
     const _missedBatchAttemptAt=new Map();
     const invalidateDataCache=()=>{};
     const renderDashboard=async()=>{};
     ${fn}
     return logMissedDoseActivities;`)(
    async (_url: string, options: any) => { posts.push({ body: JSON.parse(options.body), timeout: options.timeout }); return { ok: true, json: async () => ({ created: 0 }) }; },
    () => Date.now() - 2 * 60 * 60_000,
    () => 'PENDING',
    'https://dosebuddy.test/api',
    console
  );
  const medicines = [{ id: 3, times: ['08:00'] }];
  await run(medicines, '2026-12-17');
  await run(medicines, '2026-12-17');
  assert.equal(posts.length, 1);
  assert.equal(posts[0].body[0].medicationId, 3);
  assert.equal(posts[0].timeout, 30000);
});

test('reminder safety check delegates missed writes to the single batched reconciliation path', async () => {
  const source = await readFile(new URL('../DoseBuddy_frontend/app.js', import.meta.url), 'utf8');
  const fn = extractFunction(source, 'function checkReminders(');
  assert.match(fn, /logMissedDoseActivities\(medsCache, todayStr\)/);
  assert.doesNotMatch(fn, /markDoseMissed|\/logs\/mark-missed-batch/);
});

test('dashboard refill loads share one request and cool down after a failed request', async () => {
  const source = await readFile(new URL('../DoseBuddy_frontend/app.js', import.meta.url), 'utf8');
  const fn = extractFunction(source, 'async function loadRefillDock(');
  let calls = 0;
  const dock: any = { hidden: false, textContent: '', innerHTML: '' };
  const load = new Function('document', 'authFetch', 'API_BASE', 'console', 'escapeHtml',
    `let currentUser={id:1,role:'PATIENT'};
     let refillDockRequestId=0;
     let _refillDockInFlight=null;
     let _refillDockRetryAfter=0;
     ${fn}
     return loadRefillDock;`)(
    { getElementById: () => dock },
    async () => { calls++; throw new Error('simulated timeout'); },
    'https://dosebuddy.test/api', { warn() {} }, (value: string) => value
  );
  await load();
  await load();
  assert.equal(calls, 1, 'a failed refill request is not retried on every dashboard render');
});
