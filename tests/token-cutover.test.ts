import test from "node:test";
import assert from "node:assert/strict";
import bcrypt from "bcryptjs";
import worker from "../cloudflare-worker/index.ts";

const secret = "cutover-only-unit-secret";
const first = { id: 1, email: "old@example.test", password_hash: bcrypt.hashSync("password", 4), auth_version: 0, role: "PATIENT", name: "Old" };
const replacement = { ...first, email: "new@example.test", name: "New" };
let current = first;
const env: any = {
  JWT_SECRET: secret,
  TEST_DB_FACTORY: async () => ({
    query: async (sql: string, params: unknown[] = []) => {
      if (sql.includes("FROM users WHERE email=?")) return [[current.email === params[0] ? current : undefined].filter(Boolean), undefined];
      if (sql.includes("FROM users WHERE id=?")) return [[current.id === params[0] ? current : undefined].filter(Boolean), undefined];
      if (sql.includes("FROM auth_external_identities")) return [[], undefined];
      throw new Error(`Unexpected test query: ${sql}`);
    },
    end: async () => {}
  })
};
const post = (route: string, body: object) => worker.fetch(new Request(`https://dosebuddy.test/api/auth/${route}`, {
  method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body)
}), env);
const protectedGet = (token: string) => worker.fetch(new Request("https://dosebuddy.test/api/auth/identities", {
  headers: { authorization: `Bearer ${token}` }
}), env);

async function signWithClaims(token: string, changes: Record<string, unknown>) {
  const [header, payload] = token.split(".");
  const parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  const updated = Buffer.from(JSON.stringify({ ...parsed, ...changes })).toString("base64url");
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${header}.${updated}`));
  return `${header}.${updated}.${Buffer.from(signature).toString("base64url")}`;
}

test("TiDB cutover rejects old-ID collisions for access and refresh sessions", async () => {
  current = first;
  const issued = await post("login", { email: first.email, password: "password" });
  assert.equal(issued.status, 200);
  const { accessToken, refreshToken }: any = await issued.json();
  assert.equal((await protectedGet(accessToken)).status, 200);
  assert.equal((await post("refresh", { refreshToken })).status, 200);

  current = replacement;
  assert.equal((await protectedGet(accessToken)).status, 401, "reused numeric ID cannot inherit access");
  assert.equal((await post("refresh", { refreshToken })).status, 401, "reused numeric ID cannot refresh");
  assert.equal((await protectedGet(refreshToken)).status, 401, "refresh token has no access purpose");
  assert.equal((await post("refresh", { refreshToken: accessToken })).status, 401, "access token has no refresh purpose");

  current = first;
  assert.equal((await protectedGet(await signWithClaims(accessToken, { aud: undefined }))).status, 401, "pre-cutover token is rejected");
  assert.equal((await protectedGet(await signWithClaims(accessToken, { authVersion: undefined }))).status, 401);
  assert.equal((await protectedGet(await signWithClaims(accessToken, { sub: replacement.email }))).status, 401);
  assert.equal((await post("refresh", { refreshToken: await signWithClaims(refreshToken, { sub: replacement.email }) })).status, 401);
  current = { ...first, auth_version: 1 };
  assert.equal((await protectedGet(accessToken)).status, 401);
  assert.equal((await post("refresh", { refreshToken })).status, 401);
});
