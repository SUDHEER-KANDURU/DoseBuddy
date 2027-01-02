import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

function extractFunction(source: string, signature: string): string {
  const start = source.indexOf(signature);
  assert.ok(start >= 0, `Missing ${signature}`);
  const bodyStart = source.indexOf(') {', start);
  assert.ok(bodyStart >= 0, `Missing body for ${signature}`);
  const open = bodyStart + 2;
  let depth = 0;
  for (let i = open; i < source.length; i++) {
    if (source[i] === '{') depth++;
    else if (source[i] === '}' && --depth === 0) return source.slice(start, i + 1);
  }
  throw new Error(`Unbalanced ${signature}`);
}

const appSource = readFile(new URL('../DoseBuddy_frontend/app.js', import.meta.url), 'utf8');

test('a DNS failure retains the refresh token and a later refresh succeeds', async () => {
  const refreshSource = extractFunction(await appSource, 'async function refreshAccessToken(');
  let calls = 0;
  const stored: unknown[][] = [];
  const refresh = new Function('fetch', 'getRefreshToken', 'storeTokens', 'console', 'API_BASE',
    `let _refreshPromise = null; ${refreshSource}; return refreshAccessToken;`)(
    async () => {
      if (++calls === 1) throw new TypeError('Failed to fetch');
      return { ok: true, status: 200, json: async () => ({ accessToken: 'new-access', refreshToken: 'new-refresh', expiresIn: 900 }) };
    },
    () => 'original-refresh',
    (...values: unknown[]) => stored.push(values),
    { error: () => assert.fail('expected network failures must not print raw errors') },
    'https://dosebuddy.test/api'
  );

  assert.equal(await refresh(), undefined);
  assert.deepEqual(stored, []);
  assert.equal(await refresh(), 'new-access');
  assert.deepEqual(stored, [['new-access', 'new-refresh', 900]]);
  assert.equal(calls, 2);
});

test('an invalid refresh token is distinguished from temporary server failure', async () => {
  const refreshSource = extractFunction(await appSource, 'async function refreshAccessToken(');
  const makeRefresh = (status: number) => new Function('fetch', 'getRefreshToken', 'storeTokens', 'API_BASE',
    `let _refreshPromise = null; ${refreshSource}; return refreshAccessToken;`)(
    async () => ({ ok: false, status }), () => 'original-refresh',
    () => assert.fail('failed refresh must not store tokens'), 'https://dosebuddy.test/api'
  );
  assert.equal(await makeRefresh(401)(), null);
  assert.equal(await makeRefresh(503)(), undefined);
});

test('a refresh from a signed-out account cannot replace a newer login', async () => {
  const refreshSource = extractFunction(await appSource, 'async function refreshAccessToken(');
  let complete!: (response: unknown) => void;
  let currentRefresh = 'old-session';
  let stored = 0;
  const refresh = new Function('fetch', 'getRefreshToken', 'storeTokens', 'API_BASE',
    `let _refreshPromise = null; ${refreshSource}; return refreshAccessToken;`)(
    () => new Promise(resolve => { complete = resolve; }),
    () => currentRefresh,
    () => { stored++; }, 'https://dosebuddy.test/api');
  const oldAttempt = refresh();
  currentRefresh = 'new-session';
  complete({ ok: true, status: 200, json: async () => ({ accessToken: 'old-access', refreshToken: 'rotated-old', expiresIn: 900 }) });
  assert.equal(await oldAttempt, undefined);
  assert.equal(stored, 0);
});

test('a transient refresh failure does not log out or send a protected request', async () => {
  const authFetchSource = extractFunction(await appSource, 'async function authFetch(');
  let logouts = 0;
  let protectedRequests = 0;
  const authFetch = new Function('isAccessTokenExpired', 'refreshAccessToken', '_handleAuthExpiry',
    'getAccessToken', 'fetch',
    `let _jsonSessionEpoch = 0; ${authFetchSource}; return authFetch;`)(
    () => true, async () => undefined, () => { logouts++; }, () => 'old-access',
    async () => { protectedRequests++; return { ok: true, status: 200 }; }
  );
  await assert.rejects(authFetch('https://dosebuddy.test/api/user/profile/1'), /Connection unavailable/);
  assert.equal(logouts, 0);
  assert.equal(protectedRequests, 0);
});

test('a confirmed invalid refresh token ends the session', async () => {
  const authFetchSource = extractFunction(await appSource, 'async function authFetch(');
  let logouts = 0;
  const authFetch = new Function('isAccessTokenExpired', 'refreshAccessToken', '_handleAuthExpiry',
    'getAccessToken', 'fetch',
    `let _jsonSessionEpoch = 0; ${authFetchSource}; return authFetch;`)(
    () => true, async () => null, () => { logouts++; }, () => 'old-access',
    async () => assert.fail('protected request must not run after expiry')
  );
  await assert.rejects(authFetch('https://dosebuddy.test/api/user/profile/1'), /Session expired/);
  assert.equal(logouts, 1);
});

test('a protected 401 followed by a temporary refresh failure keeps the session', async () => {
  const authFetchSource = extractFunction(await appSource, 'async function authFetch(');
  let logouts = 0;
  let requests = 0;
  const authFetch = new Function('isAccessTokenExpired', 'refreshAccessToken', '_handleAuthExpiry',
    'getAccessToken', 'fetch',
    `let _jsonSessionEpoch = 0; ${authFetchSource}; return authFetch;`)(
    () => false, async () => undefined, () => { logouts++; }, () => 'old-access',
    async () => { requests++; return { status: 401 }; }
  );
  await assert.rejects(authFetch('https://dosebuddy.test/api/user/profile/1'), /Connection unavailable/);
  assert.equal(logouts, 0);
  assert.equal(requests, 1, 'the protected request is not repeated with an unrefreshed token');
});

test('an old protected 401 cannot refresh or retry under a newly signed-in account', async () => {
  const authFetchSource = extractFunction(await appSource, 'async function authFetch(');
  let finishOld!: (value: unknown) => void;
  let requests = 0;
  let refreshes = 0;
  const client = new Function('isAccessTokenExpired', 'refreshAccessToken', '_handleAuthExpiry',
    'getAccessToken', 'fetch',
    `let _jsonSessionEpoch = 0; ${authFetchSource}; return {
      call: authFetch, switchAccount: () => { _jsonSessionEpoch++; }
    };`)(
    () => false, async () => { refreshes++; return 'new-access'; }, () => assert.fail('new account must not be signed out'),
    () => 'old-access', () => {
      requests++;
      return new Promise(resolve => { finishOld = resolve; });
    }
  );
  const oldRead = client.call('/api/health-reports');
  client.switchAccount();
  finishOld({ status: 401 });
  await assert.rejects(oldRead, /Session changed/);
  assert.equal(requests, 1);
  assert.equal(refreshes, 0);
});

test('signed-in navigation does not initialize Google before the linking panel opens', async () => {
  const switchSource = extractFunction(await appSource, 'function switchView(');
  let googleInitializations = 0;
  let dashboardRenders = 0;
  const document = {
    body: { classList: { toggle: () => {} } },
    querySelectorAll: () => [],
    getElementById: () => ({ classList: { add: () => {} }, setAttribute: () => {} })
  };
  const switchView = new Function('document', 'currentUser', 'getRefreshToken',
    'stopReminderAudio', 'renderDashboard', 'setupGoogleSignIn', 'refreshCaregiverDashboardEmergency',
    `${switchSource}; return switchView;`)(
    document, { id: 1 }, () => 'refresh-token', () => {},
    () => { dashboardRenders++; }, () => { googleInitializations++; }, () => {}
  );
  switchView('dashboard-view');
  assert.equal(dashboardRenders, 1);
  assert.equal(googleInitializations, 0);
  switchView('profile-view');
  assert.equal(googleInitializations, 0);
  const privacySource = extractFunction(await appSource, 'function openPrivacyModal(');
  const openPrivacy = new Function('document', 'openModal', 'loadExistingEmailVerification', 'setupGoogleSignIn',
    `${privacySource}; return openPrivacyModal;`)(
    { getElementById: () => ({ value: '', textContent: '', style: {} }) },
    (id: string) => assert.equal(id, 'modal-privacy'), async () => {},
    () => { googleInitializations++; }
  );
  openPrivacy();
  assert.equal(googleInitializations, 1);
});
