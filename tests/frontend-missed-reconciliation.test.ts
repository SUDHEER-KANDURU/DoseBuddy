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
     ${fn}
     return logMissedDoseActivities;`)(
    async (_url: string, options: any) => { posts.push(JSON.parse(options.body)); return { ok: true }; },
    () => Date.now() - 2 * 60 * 60_000,
    () => 'PENDING',
    'https://dosebuddy.test/api',
    console
  );
  const medicines = [{ id: 3, times: ['08:00'] }];
  await run(medicines, '2026-12-17');
  await run(medicines, '2026-12-17');
  assert.equal(posts.length, 1);
  assert.equal(posts[0][0].medicationId, 3);
});
