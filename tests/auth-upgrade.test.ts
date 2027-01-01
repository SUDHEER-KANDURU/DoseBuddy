import test from "node:test";
import assert from "node:assert/strict";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { normalizedEmail, verifyGoogleToken } from "../cloudflare-worker/auth-upgrade.ts";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import worker from "../cloudflare-worker/index.ts";

test("Google credential requires trusted signature, issuer, audience, expiry and verified email", async () => {
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const jwk = { ...await exportJWK(publicKey), kid: "local-auth-test", alg: "RS256", use: "sig" };
  const keys = createLocalJWKSet({ keys: [jwk] });
  const sign = async (claims: Record<string, unknown>, issuer = "https://accounts.google.com", audience = "dosebuddy-test-client") =>
    new SignJWT({ sub: "google-unique-subject", email: "patient@example.test", name: "Patient", email_verified: true, ...claims })
      .setProtectedHeader({ alg: "RS256", kid: "local-auth-test" }).setIssuer(issuer).setAudience(audience)
      .setIssuedAt().setExpirationTime(claims.exp ? Number(claims.exp) : "5m").sign(privateKey);
  assert.equal((await verifyGoogleToken(await sign({}), "dosebuddy-test-client", keys)).sub, "google-unique-subject");
  await assert.rejects(verifyGoogleToken(await sign({}, "https://evil.example"), "dosebuddy-test-client", keys));
  await assert.rejects(verifyGoogleToken(await sign({}, undefined, "other-client"), "dosebuddy-test-client", keys));
  await assert.rejects(verifyGoogleToken(await sign({ email_verified: false }), "dosebuddy-test-client", keys));
  await assert.rejects(verifyGoogleToken(await sign({ exp: Math.floor(Date.now() / 1000) - 1 }), "dosebuddy-test-client", keys));
  const [wrong] = await Promise.all([generateKeyPair("RS256")]);
  const forged = await new SignJWT({ sub: "google-unique-subject", email: "patient@example.test", email_verified: true })
    .setProtectedHeader({ alg: "RS256", kid: "local-auth-test" }).setIssuer("https://accounts.google.com")
    .setAudience("dosebuddy-test-client").setExpirationTime("5m").sign(wrong.privateKey);
  await assert.rejects(verifyGoogleToken(forged, "dosebuddy-test-client", keys));
});

test("email normalization rejects malformed or oversized addresses", () => {
  assert.equal(normalizedEmail("  PATIENT@Example.Test  "), "patient@example.test");
  assert.equal(normalizedEmail("bad address"), null);
  assert.equal(normalizedEmail("x".repeat(255) + "@example.test"), null);
});

test("registration UI requires verification before password and keeps recovery connected", () => {
  const html = readFileSync(new URL("../DoseBuddy_frontend/index.html", import.meta.url), "utf8");
  const app = readFileSync(new URL("../DoseBuddy_frontend/app.js", import.meta.url), "utf8");
  assert.match(html, /id="signup-password-fields" hidden/);
  assert.match(html, /id="google-signin-button"/);
  assert.match(html, /id="google-link-button"/);
  assert.match(app, /\/auth\/registration\/start/);
  assert.match(app, /registrationTicket = data\.registrationTicket/);
  assert.match(app, /\/auth\/reset-password/);
  assert.match(app, /\/auth\/google\/link/);
});

test("Continue with Google renders both buttons and routes credentials to sign-in or explicit link", async () => {
  const app = readFileSync(new URL("../DoseBuddy_frontend/app.js", import.meta.url), "utf8");
  const start = app.indexOf("async function setupGoogleSignIn()");
  const end = app.indexOf("async function loadExistingEmailVerification()", start);
  assert.ok(start >= 0 && end > start);
  const elements = new Map<string, any>();
  const element = (id: string) => {
    if (!elements.has(id)) elements.set(id, { id, hidden: true, dataset: {}, style: {}, textContent: "", value: "",
      listeners: new Map(), addEventListener(name: string, listener: any) { this.listeners.set(name, listener); },
      reset() {},
      querySelector(selector: string) { return selector.includes("google-role") ? { value: "CAREGIVER" } : null; } });
    return elements.get(id);
  };
  element("google-link-password").value = "local-test-password";
  element("google-terms").checked = true;
  const rendered: Array<{ id: string; state: string }> = [];
  const requests: Array<{ url: string; body: any; authorized: boolean }> = [];
  const completed: any[] = [];
  let googleServerError = false;
  let missingTerms = false;
  const pageClasses = new Set<string>();
  let callback: (value: { credential: string; state: string }) => Promise<void>;
  const context = {
    API_BASE: "https://api.example.test/api", console,
    Intl: { DateTimeFormat: () => ({ resolvedOptions: () => ({ timeZone: "Asia/Kolkata" }) }) },
    document: {
      getElementById: element,
      querySelector: (selector: string) => selector === ".auth-page"
        ? { classList: { add: (name: string) => pageClasses.add(name), remove: (name: string) => pageClasses.delete(name) } } : null,
      createElement: () => ({ onload: null as null | (() => void), onerror: null as null | (() => void) }),
      head: { appendChild: (script: { onload?: () => void }) => queueMicrotask(() => script.onload?.()) }
    },
    window: { google: { accounts: { id: {
      initialize: (options: { callback: typeof callback }) => { callback = options.callback; },
      renderButton: (target: { id: string }, options: { state: string }) => rendered.push({ id: target.id, state: options.state })
    } } } },
    fetch: async (url: string, options?: { body: string }) => {
      if (url.endsWith("/auth/config")) return { json: async () => ({ googleClientId: "public-test-client" }) };
      requests.push({ url, body: JSON.parse(options!.body), authorized: false });
      if (googleServerError) return { ok: false, json: async () => ({ message: "Internal server error" }) };
      if (missingTerms) return { ok: false, status: 400, json: async () => ({ message: "Accept the Terms & Conditions before creating an account" }) };
      if (requests.at(-1)?.body.credential === "mock-new-identity" && !requests.at(-1)?.body.completeRegistration)
        return { ok: false, status: 428, json: async () => ({ registrationRequired: true, email: "new@example.test", suggestedName: "New User" }) };
      return { ok: true, json: async () => ({ id: 7, accessToken: "mock-token" }) };
    },
    authFetch: async (url: string, options: { body: string }) => {
      requests.push({ url, body: JSON.parse(options.body), authorized: true });
      return { ok: true, json: async () => ({ linked: true }) };
    },
    completeLoginFromResponse: (value: any) => completed.push(value),
    getLanguage: () => 'te'
  };
  const setup = runInNewContext(`${app.slice(start, end)}\nsetupGoogleSignIn`, context) as () => Promise<void>;
  await setup();
  assert.deepEqual(rendered, [{ id: "google-signin-button", state: "signin" }, { id: "google-link-button", state: "link" }]);
  assert.equal(element("google-auth-area").hidden, false);
  await callback!({ credential: "mock-google-token", state: "signin" });
  assert.equal(requests[0].url, "https://api.example.test/api/auth/google");
  assert.equal(requests[0].body.acceptedTerms, true);
  assert.equal(requests[0].body.timeZone, "Asia/Kolkata");
  assert.equal(requests[0].authorized, false);
  assert.equal(completed[0].id, 7);
  await callback!({ credential: "mock-link-token", state: "link" });
  assert.equal(requests[1].url, "https://api.example.test/api/auth/google/link");
  assert.equal(requests[1].body.currentPassword, "local-test-password");
  assert.equal(requests[1].authorized, true);
  assert.equal(element("google-link-password").value, "");
  googleServerError = true;
  await callback!({ credential: "mock-google-token", state: "signin" });
  assert.equal(element("google-auth-error").textContent, "Internal server error");
  assert.equal(completed.length, 1, "failed Google response does not create a browser session");
  googleServerError = false;
  missingTerms = true;
  element("google-terms").checked = false;
  await callback!({ credential: "mock-new-account-token", state: "signin" });
  assert.equal(requests[3].body.acceptedTerms, false);
  assert.ok(pageClasses.has("google-consent-needed"), "new Google accounts can see the consent control");
  assert.match(element("google-auth-error").textContent, /accept the Terms below/);
  assert.equal(completed.length, 1, "missing consent does not create a browser session");
  missingTerms = false;
  await callback!({ credential: "mock-new-identity", state: "signin" });
  assert.equal(element("google-complete-form").hidden, false);
  assert.equal(element("google-complete-name").value, "New User");
  assert.equal(element("google-complete-email").textContent, "new@example.test");
  element("google-complete-terms").checked = true;
  const submit = element("google-complete-form").listeners.get("submit");
  await submit({ preventDefault() {} });
  assert.equal(requests.at(-1)?.body.completeRegistration, true);
  assert.equal(requests.at(-1)?.body.role, "CAREGIVER");
  assert.equal(requests.at(-1)?.body.language, "te");
  assert.equal(completed.length, 2, "new Google account completes only after role and profile review");
});

test("browser CORS allows only configured exact frontend origins", async () => {
  const env = { ALLOWED_CORS_ORIGINS: "https://dosebuddy-frontend.dosebuddy-health.workers.dev,http://127.0.0.1:8788" } as any;
  const request = (origin: string, method = "GET") => new Request("https://dosebuddy.example.test/api/health", { method, headers: { Origin: origin } });
  const production = await worker.fetch(request("https://dosebuddy-frontend.dosebuddy-health.workers.dev"), env);
  assert.equal(production.headers.get("access-control-allow-origin"), "https://dosebuddy-frontend.dosebuddy-health.workers.dev");
  const local = await worker.fetch(request("http://127.0.0.1:8788", "OPTIONS"), env);
  assert.equal(local.status, 204);
  assert.equal(local.headers.get("access-control-allow-origin"), "http://127.0.0.1:8788");
  const unrelated = await worker.fetch(request("https://untrusted.example.test"), env);
  assert.equal(unrelated.headers.get("access-control-allow-origin"), null);
  const lookalike = await worker.fetch(request("https://dosebuddy-frontend.dosebuddy-health.workers.dev.evil.test"), env);
  assert.equal(lookalike.headers.get("access-control-allow-origin"), null);
});

test("missing Google and email configuration fails safely before database access", async () => {
  const env = {} as any;
  const google = await worker.fetch(new Request("https://dosebuddy.example.test/api/auth/google", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ credential: "untrusted" })
  }), env);
  assert.equal(google.status, 503);
  assert.deepEqual(await google.json(), { message: "Google sign-in is temporarily unavailable" });
  const missingJwt = await worker.fetch(new Request("https://dosebuddy.example.test/api/auth/google", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ credential: "untrusted" })
  }), { TEST_GOOGLE_VERIFIER: async () => { throw new Error("must not verify"); },
    TEST_DB_FACTORY: async () => { throw new Error("must not connect"); } } as any);
  assert.equal(missingJwt.status, 503, "missing JWT secret stops before Google verification or database writes");
  const email = await worker.fetch(new Request("https://dosebuddy.example.test/api/auth/registration/start", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: "patient@example.test" })
  }), env);
  assert.equal(email.status, 503);
  assert.deepEqual(await email.json(), { message: "Email verification is temporarily unavailable" });
});

test("Google sign-in reports a missing auth migration without exposing identity or SQL details", async () => {
  const marker = "private-patient@example.test";
  let rolledBack = 0;
  const db = {
    async beginTransaction() {},
    async rollback() { rolledBack++; },
    async end() {},
    async query(sql: string) {
      assert.match(sql, /auth_external_identities/);
      throw Object.assign(new Error(`Table 'testdb.auth_external_identities' doesn't exist for ${marker}`), {
        code: "ER_NO_SUCH_TABLE", errno: 1146
      });
    }
  };
  const logs: string[] = [];
  const original = console.error;
  console.error = (...values: unknown[]) => { logs.push(values.map(String).join(" ")); };
  try {
    const response = await worker.fetch(new Request("https://dosebuddy.test/api/auth/google", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ credential: "private-google-token", acceptedTerms: true })
    }), {
      JWT_SECRET: "disposable-google-session-secret",
      TEST_GOOGLE_VERIFIER: async () => ({ sub: "private-subject", email: marker, name: "Patient" }),
      TEST_DB_FACTORY: async () => db
    } as any);
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { message: "Google sign-in is temporarily unavailable" });
    assert.match(response.headers.get("x-request-id") || "", /^[a-f0-9-]{36}$/);
    assert.equal(rolledBack, 1);
    assert.match(logs.join(" "), /"stage":"identity_lookup"/);
    assert.match(logs.join(" "), /"category":"schema_unavailable"/);
    assert.doesNotMatch(logs.join(" "), /private-patient|private-google-token|private-subject|doesn't exist/);
  } finally { console.error = original; }
});

test("fresh Google identity must choose a role and linked sign-ins cannot change it", async () => {
  const statements: string[] = [];
  let user: any = null;
  let linked = false;
  const db = {
    async beginTransaction() {}, async commit() {}, async rollback() {}, async end() {},
    async query(sql: string, values: any[] = []) {
      statements.push(sql);
      if (sql.includes("FROM auth_external_identities")) return [linked ? [{ user_id: 61 }] : [], undefined];
      if (sql.startsWith("UPDATE auth_external_identities")) return [{ affectedRows: 1 }, undefined];
      if (sql.includes("FROM users WHERE email=")) return [[], undefined];
      if (sql.startsWith("INSERT INTO users")) {
        user = { id: 61, email: "fresh@example.test", name: values[0], role: values[3],
          phone: values[4], dob: values[5], gender: values[6], emergency_contact: values[7],
          time_zone: values[8], auth_version: 0, accepted_terms: 1, patient_email: null };
        return [{ insertId: 61 }, undefined];
      }
      if (sql.startsWith("UPDATE users SET language_code=")) {
        user.language_code = values[0];
        return [{ affectedRows: 1 }, undefined];
      }
      if (sql.startsWith("INSERT INTO auth_external_identities")) { linked = true; return [{ insertId: 1 }, undefined]; }
      if (sql.includes("FROM users WHERE id=")) return [[user], undefined];
      throw new Error(`Unexpected test query: ${sql}`);
    }
  };
  const env = { JWT_SECRET: "synthetic-google-role-test-secret", TEST_GOOGLE_VERIFIER: async () =>
    ({ sub: "fresh-google-subject", email: "fresh@example.test", name: "Suggested Name" }),
    TEST_DB_FACTORY: async () => db } as any;
  const post = (body: object) => worker.fetch(new Request("https://dosebuddy.test/api/auth/google", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ credential: "synthetic", ...body })
  }), env);
  const setup = await post({});
  assert.equal(setup.status, 428);
  assert.equal((await setup.json() as any).registrationRequired, true);
  assert.equal(user, null, "role preview cannot create a patient account");
  assert.equal((await post({ completeRegistration: true, name: "Caregiver", acceptedTerms: true })).status, 400);
  assert.equal(user, null, "missing role cannot create an account");
  const created = await post({ completeRegistration: true, role: "CAREGIVER", name: "Caregiver",
    acceptedTerms: true, dob: "1990-01-02", phone: "5550100", language: "te" });
  assert.equal(created.status, 200);
  const createdAccount = await created.json() as any;
  assert.equal(createdAccount.role, "CAREGIVER");
  assert.equal(createdAccount.language, "te");
  assert.equal(createdAccount.languageSyncAvailable, true);
  assert.equal(user.phone, "5550100");
  const signedIn = await post({ completeRegistration: true, role: "PATIENT", name: "Changed", acceptedTerms: true, language: "hi" });
  assert.equal(signedIn.status, 200);
  const existingAccount = await signedIn.json() as any;
  assert.equal(existingAccount.role, "CAREGIVER");
  assert.equal(existingAccount.language, "te", "a saved account preference wins on another device");
  assert.equal(user.role, "CAREGIVER");
  assert.equal(statements.filter(sql => sql.startsWith("INSERT INTO users")).length, 1);
});

test("unexpected Google database failure keeps a generic 500 with a safe correlation ID", async () => {
  const db = {
    async beginTransaction() {}, async rollback() {}, async end() {},
    async query() { throw Object.assign(new Error("private patient data"), { code: "ER_LOCK_DEADLOCK" }); }
  };
  const logs: string[] = [];
  const original = console.error;
  console.error = (...values: unknown[]) => { logs.push(values.map(String).join(" ")); };
  try {
    const response = await worker.fetch(new Request("https://dosebuddy.test/api/auth/google", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ credential: "private-token", acceptedTerms: true })
    }), { JWT_SECRET: "disposable-google-session-secret",
      TEST_GOOGLE_VERIFIER: async () => ({ sub: "subject", email: "patient@example.test", name: "Patient" }),
      TEST_DB_FACTORY: async () => db } as any);
    assert.equal(response.status, 500);
    assert.deepEqual(await response.json(), { message: "Internal server error" });
    assert.match(response.headers.get("x-request-id") || "", /^[a-f0-9-]{36}$/);
    assert.match(logs.join(" "), /"category":"unexpected"/);
    assert.doesNotMatch(logs.join(" "), /private patient data|private-token|patient@example\.test/);
  } finally { console.error = original; }
});

test("signup database errors do not log an address or secret from the provider message", async () => {
  const marker = "private-email-and-secret@example.test";
  const db = {
    async beginTransaction() {},
    async rollback() {},
    async end() {},
    async query() {
      throw Object.assign(new Error(`Database rejected ${marker}`), {
        code: "ER_BAD_FIELD_ERROR", errno: 1054, sqlState: "42S22", sqlMessage: `Database error involving '${marker}'`
      });
    }
  };
  const logged: string[] = [];
  const original = console.error;
  console.error = (...values: unknown[]) => { logged.push(values.map(String).join(" ")); };
  try {
    const response = await worker.fetch(new Request("https://dosebuddy.test/api/auth/signup", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Patient", email: "patient@example.test", password: "password123",
        acceptedTerms: true, registrationTicket: "disposable-ticket" })
    }), { OTP_HMAC_SECRET: "different-local-secret", TEST_DB_FACTORY: async () => db } as any);
    assert.equal(response.status, 500);
    assert.ok(logged.some(line => line.includes("auth.signup")));
    assert.ok(!logged.some(line => line.includes(marker)));
  } finally { console.error = original; }
});
