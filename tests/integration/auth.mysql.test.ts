import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createConnection } from "mysql2/promise";
import bcrypt from "bcryptjs";
import worker from "../../cloudflare-worker/index.ts";
import { MailDeliveryError } from "../../cloudflare-worker/gmail-smtp.ts";
import { disposableMysqlConfig } from "./safe-db.ts";

const config = disposableMysqlConfig();
test("authentication migration and account flows on disposable MySQL", { skip: !config }, async () => {
  const db = await createConnection({ ...config!, timezone: "Z", multipleStatements: false, disableEval: true });
  const sent: Array<{ email: string; code: string; purpose: string }> = [];
  const env: any = {
    JWT_SECRET: "disposable-auth-test-secret", OTP_HMAC_SECRET: "different-disposable-otp-secret",
    TEST_DB_FACTORY: () => createConnection({ ...config!, timezone: "Z", multipleStatements: false, disableEval: true }),
    TEST_EMAIL_SENDER: async (email: string, code: string, purpose: string) => { sent.push({ email, code, purpose }); },
    TEST_GOOGLE_VERIFIER: async (token: string) => {
      if (!token.startsWith("test:")) throw new Error("bad token");
      const email = token.slice(5);
      return { sub: `subject:${email}`, email, name: "Google Test" };
    }
  };
  const post = (route: string, body: object, bearer?: string) => worker.fetch(new Request(`https://dosebuddy.test/api/auth/${route}`, {
    method: "POST", headers: { "content-type": "application/json", ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) }, body: JSON.stringify(body)
  }), env);
  try {
    await db.query(`CREATE TABLE users (
      id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,name VARCHAR(100) NOT NULL,email VARCHAR(254) NOT NULL UNIQUE,
      password_hash VARCHAR(255) NOT NULL,role VARCHAR(32) NOT NULL,patient_email VARCHAR(254) NULL,
      phone VARCHAR(32) NULL,dob DATE NULL,gender VARCHAR(40) NULL,emergency_contact VARCHAR(32) NULL,
      accepted_terms TINYINT NOT NULL DEFAULT 1,time_zone VARCHAR(64) NULL,
      accepted_terms_timestamp DATETIME(3) NULL,created_at DATETIME(3) NULL,updated_at DATETIME(3) NULL)`);
    await db.query("INSERT INTO users(name,email,password_hash,role,time_zone) VALUES ('Legacy','legacy@example.test',?,'PATIENT','UTC')", [await bcrypt.hash("legacy-password", 10)]);
    assert.equal((await post("login", { email: "legacy@example.test", password: "legacy-password" })).status, 200,
      "legacy password login remains available before the auth migration");
    const beforeMigration = await post("google", { credential: "test:before-migration@example.test", acceptedTerms: true });
    assert.equal(beforeMigration.status, 503, "missing Google identity table returns a controlled error");
    const [beforeMigrationUsers]: any = await db.query("SELECT id FROM users WHERE email='before-migration@example.test'");
    assert.equal(beforeMigrationUsers.length, 0, "failed Google sign-in does not create a partial user");
    const migration = readFileSync(new URL("../../scripts/migration/authentication-upgrade.sql", import.meta.url), "utf8").replace(/^--.*$/gm, "");
    for (let pass = 0; pass < 2; pass++) for (const sql of migration.split(";").map(s => s.trim()).filter(Boolean)) await db.query(sql);
    // Production's additive account-language migration is already applied.
    // Keep the disposable auth fixture at the same schema before exercising OTP.
    const languageMigration = readFileSync(new URL("../../scripts/migration/account-language.sql", import.meta.url), "utf8")
      .replace(/^--.*$/gm, "").trim();
    await db.query(languageMigration);
    const [legacyRows]: any = await db.query("SELECT id,email_verified_at,auth_version FROM users WHERE email='legacy@example.test'");
    assert.equal(legacyRows[0].email_verified_at, null);
    assert.equal(legacyRows[0].auth_version, 0);
    const legacyLogin = await post("login", { email: "legacy@example.test", password: "legacy-password" });
    assert.equal(legacyLogin.status, 200);
    const legacyTokens: any = await legacyLogin.json();

    const start = await post("registration/start", { email: "new@example.test", name: "New Patient" });
    assert.equal(start.status, 200);
    assert.equal(sent.length, 1);
    const code = sent[0].code;
    const [challenge]: any = await db.query("SELECT otp_hash,attempt_count FROM auth_otp_challenges WHERE email='new@example.test'");
    assert.notEqual(challenge[0].otp_hash, code);
    assert.equal((await post("verify-email", { email: "new@example.test", otp: "000000" })).status, 400);
    const verified = await post("verify-email", { email: "new@example.test", otp: code });
    assert.equal(verified.status, 200);
    const { registrationTicket }: any = await verified.json();
    assert.equal(typeof registrationTicket, "string");
    assert.equal((await post("verify-email", { email: "new@example.test", otp: code })).status, 400);
    assert.equal((await post("signup", { name: "New Patient", email: "new@example.test", password: "new-password", acceptedTerms: true })).status, 403);
    const created = await post("signup", { name: "New Patient", email: "new@example.test", password: "new-password", registrationTicket, acceptedTerms: true });
    assert.equal(created.status, 200);
    assert.equal((await post("signup", { name: "New Patient", email: "new@example.test", password: "new-password", registrationTicket, acceptedTerms: true })).status, 403);
    assert.equal((await post("login", { email: "new@example.test", password: "new-password" })).status, 200);
    const [newRows]: any = await db.query("SELECT email_verified_at FROM users WHERE email='new@example.test'");
    assert.ok(newRows[0].email_verified_at);

    const setup = await post("google", { credential: "test:google@example.test" });
    assert.equal(setup.status, 428);
    assert.equal((await setup.json() as any).registrationRequired, true);
    const [beforeSetup]: any = await db.query("SELECT id FROM users WHERE email='google@example.test'");
    assert.equal(beforeSetup.length, 0, "Google lookup does not create an account");
    assert.equal((await post("google", { credential: "test:google@example.test", completeRegistration: true,
      name: "Google Test", role: "CAREGIVER", acceptedTerms: false })).status, 400);
    const google = await post("google", { credential: "test:google@example.test", completeRegistration: true,
      name: "Google Test", role: "CAREGIVER", acceptedTerms: true, dob: "1990-01-02", phone: "5550100" });
    assert.equal(google.status, 200);
    const googleUser: any = await google.json();
    assert.equal(googleUser.role, "CAREGIVER");
    const [savedGoogle]: any = await db.query("SELECT role,phone,dob FROM users WHERE id=?", [googleUser.id]);
    assert.equal(savedGoogle[0].role, "CAREGIVER");
    assert.equal(savedGoogle[0].phone, "5550100");
    const again: any = await (await post("google", { credential: "test:google@example.test" })).json();
    assert.equal(again.id, googleUser.id);
    assert.equal(again.role, "CAREGIVER", "existing Google sign-in keeps the original role");
    assert.equal((await post("google", { credential: "test:legacy@example.test" })).status, 409);
    assert.equal((await post("google/link", { credential: "test:legacy@example.test", currentPassword: "wrong" }, legacyTokens.accessToken)).status, 403);
    assert.equal((await post("google/link", { credential: "test:legacy@example.test", currentPassword: "legacy-password" }, legacyTokens.accessToken)).status, 200);
    const linked: any = await (await post("google", { credential: "test:legacy@example.test" })).json();
    assert.equal(linked.id, legacyTokens.id);
    assert.equal((await post("google/link", { credential: "test:legacy@example.test", currentPassword: "new-password" }, (await created.json() as any).accessToken)).status, 409);

    const verifyStart = await post("email/verification/start", {}, legacyTokens.accessToken);
    assert.equal(verifyStart.status, 200);
    const legacyVerifyCode = sent.at(-1)!.code;
    assert.equal((await post("email/verification/complete", { otp: legacyVerifyCode }, legacyTokens.accessToken)).status, 200);
    assert.equal((await post("email/verification/complete", { otp: legacyVerifyCode }, legacyTokens.accessToken)).status, 400);
    const identities: any = await (await worker.fetch(new Request("https://dosebuddy.test/api/auth/identities", { headers: { authorization: `Bearer ${legacyTokens.accessToken}` } }), env)).json();
    assert.equal(identities.emailVerified, true);

    const beforeUnknownReset = sent.length;
    assert.equal((await post("forgot-password", { email: "unknown@example.test" })).status, 200);
    assert.equal(sent.length, beforeUnknownReset, "unknown reset addresses receive no email");
    assert.equal((await post("reset-password", { email: "legacy@example.test", newPassword: "new-legacy-password" })).status, 400,
      "password reset requires a six-digit OTP");
    assert.equal((await post("forgot-password", { email: "legacy@example.test" })).status, 200);
    const resetCode = sent.findLast(item => item.purpose === "RESET")!.code;
    assert.equal((await post("reset-password", { email: "legacy@example.test", otp: code, newPassword: "new-legacy-password" })).status, 400);
    assert.equal((await post("login", { email: "legacy@example.test", password: "legacy-password" })).status, 200,
      "an unrelated registration code cannot change the password");
    assert.equal((await post("reset-password", { email: "legacy@example.test", otp: resetCode, newPassword: "new-legacy-password" })).status, 200);
    assert.equal((await post("refresh", { refreshToken: legacyTokens.refreshToken })).status, 401);
    assert.equal((await worker.fetch(new Request("https://dosebuddy.test/api/auth/identities", { headers: { authorization: `Bearer ${legacyTokens.accessToken}` } }), env)).status, 401);
    assert.equal((await post("login", { email: "legacy@example.test", password: "new-legacy-password" })).status, 200);
    assert.equal((await post("reset-password", { email: "legacy@example.test", otp: resetCode, newPassword: "another-password" })).status, 400);

    const sentBeforeCooldown = sent.length;
    assert.equal((await post("registration/start", { email: "pending@example.test" })).status, 200);
    const pendingCode = sent.at(-1)!.code;
    assert.equal((await post("resend-otp", { email: "pending@example.test" })).status, 429);
    assert.equal(sent.length, sentBeforeCooldown + 1, "60-second resend cooldown prevents another message");
    const wrongCode = pendingCode === "000000" ? "111111" : "000000";
    for (let attempt = 0; attempt < 5; attempt++)
      assert.equal((await post("verify-email", { email: "pending@example.test", otp: wrongCode })).status, 400);
    assert.equal((await post("verify-email", { email: "pending@example.test", otp: pendingCode })).status, 400, "five failures lock the code");
    const [pendingUsers]: any = await db.query("SELECT id FROM users WHERE email='pending@example.test'");
    assert.equal(pendingUsers.length, 0, "abandoned registration creates no user");

    await post("registration/start", { email: "expired@example.test" });
    const expiredCode = sent.at(-1)!.code;
    await db.query("UPDATE auth_otp_challenges SET expires_at=UTC_TIMESTAMP(3)-INTERVAL 1 SECOND WHERE email='expired@example.test'");
    assert.equal((await post("verify-email", { email: "expired@example.test", otp: expiredCode })).status, 400);

    const originalSender = env.TEST_EMAIL_SENDER;
    let uncertainCode = "";
    env.TEST_EMAIL_SENDER = async (_email: string, code: string) => {
      uncertainCode = code;
      throw new MailDeliveryError("uncertain");
    };
    assert.equal((await post("registration/start", { email: "uncertain@example.test" })).status, 200);
    const [uncertainRows]: any = await db.query("SELECT otp_hash FROM auth_otp_challenges WHERE email='uncertain@example.test' AND purpose='REGISTER'");
    assert.ok(uncertainRows[0]?.otp_hash, "possibly delivered OTP remains stored as a hash");
    env.TEST_EMAIL_SENDER = originalSender;
    const beforeUncertainResend = sent.length;
    assert.equal((await post("resend-otp", { email: "uncertain@example.test" })).status, 429);
    assert.equal(sent.length, beforeUncertainResend, "uncertain send still respects the cooldown");
    assert.equal((await post("verify-email", { email: "uncertain@example.test", otp: uncertainCode })).status, 200);

    env.TEST_EMAIL_SENDER = async () => { throw new MailDeliveryError("permanent", 550); };
    assert.equal((await post("registration/start", { email: "rejected@example.test" })).status, 503);
    const [rejectedRows]: any = await db.query("SELECT otp_hash FROM auth_otp_challenges WHERE email='rejected@example.test' AND purpose='REGISTER'");
    assert.equal(rejectedRows[0]?.otp_hash, null, "confirmed rejection invalidates the OTP");
    env.TEST_EMAIL_SENDER = originalSender;

    await post("registration/start", { email: "race@example.test" });
    const raceCode = sent.at(-1)!.code;
    const race = await Promise.all([post("verify-email", { email: "race@example.test", otp: raceCode }), post("verify-email", { email: "race@example.test", otp: raceCode })]);
    assert.deepEqual(race.map(response => response.status).sort(), [200, 400], "one-time code is consumed once under concurrency");

    const freshLogin: any = await (await post("login", { email: "legacy@example.test", password: "new-legacy-password" })).json();
    const changed = await worker.fetch(new Request(`https://dosebuddy.test/api/user/change-password/${freshLogin.id}`, {
      method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${freshLogin.accessToken}` },
      body: JSON.stringify({ currentPassword: "new-legacy-password", newPassword: "changed-legacy-password" })
    }), env);
    assert.equal(changed.status, 200);
    assert.equal((await post("refresh", { refreshToken: freshLogin.refreshToken })).status, 401);
    assert.equal((await post("login", { email: "legacy@example.test", password: "new-legacy-password" })).status, 401);
    const afterChange: any = await (await post("login", { email: "legacy@example.test", password: "changed-legacy-password" })).json();
    assert.equal((await post("logout", {}, afterChange.accessToken)).status, 200);
    assert.equal((await post("refresh", { refreshToken: afterChange.refreshToken })).status, 401);
    const beforeExisting = sent.length;
    for (const route of ["registration/start", "resend-otp"]) {
      const response = await post(route, { email: "new@example.test" });
      assert.equal(response.status, 409);
      assert.deepEqual(await response.json(), { message: "Email already registered. Sign in or use Forgot password." });
    }
    assert.equal(sent.length, beforeExisting, "existing accounts receive no registration email");
  } finally { await db.end(); }
});
