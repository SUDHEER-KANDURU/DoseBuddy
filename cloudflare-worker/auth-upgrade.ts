import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from "jose";
import { selectedEmailProvider, sendEmail, type EmailConfig } from "./email-provider.ts";
import { MailDeliveryError } from "./gmail-smtp.ts";
import { serverLanguage, serverText } from "./server-localization.ts";

export type AuthDb = { query(sql: string, values?: unknown[]): Promise<[any, unknown]>; beginTransaction(): Promise<void>; commit(): Promise<void>; rollback(): Promise<void> };
export type AuthConfig = EmailConfig & { GOOGLE_CLIENT_ID?: string; OTP_HMAC_SECRET?: string; TEST_GOOGLE_VERIFIER?: (token: string) => Promise<GoogleIdentity>; TEST_EMAIL_SENDER?: (email: string, code: string, purpose: OtpPurpose) => Promise<void> };
export type OtpPurpose = "REGISTER" | "RESET" | "VERIFY";
export type GoogleIdentity = { sub: string; email: string; name: string };
function logOtpFailure(env: AuthConfig, purpose: OtpPurpose, phase: string, error: unknown, requestId?: string) {
  const mailError = error instanceof MailDeliveryError ? error : null;
  const dbCode = !mailError && typeof error === "object" && error !== null && "code" in error &&
    typeof error.code === "string" && /^ER_[A-Z0-9_]+$/.test(error.code) ? error.code : undefined;
  console.error("[Auth OTP]", JSON.stringify({
    requestId, provider: selectedEmailProvider(env) ?? "invalid", purpose, phase,
    category: mailError?.category ?? (phase.startsWith("database_") ? "database" : "unexpected"),
    stage: mailError?.stage,
    providerStatus: selectedEmailProvider(env) === "resend" ? mailError?.smtpCode : undefined,
    smtpCode: selectedEmailProvider(env) === "gmail" ? mailError?.smtpCode : undefined,
    dbCode
  }));
}
const googleKeys = createRemoteJWKSet(new URL("https://www.googleapis.com/oauth2/v3/certs"));
const encoder = new TextEncoder();
const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function normalizedEmail(value: unknown) {
  const email = String(value ?? "").trim().toLowerCase();
  return email.length <= 254 && emailPattern.test(email) ? email : null;
}

async function hmac(secret: string, value: string) {
  if (!secret) throw new Error("OTP_HMAC_SECRET is not configured");
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return Array.from(new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(value))), b => b.toString(16).padStart(2, "0")).join("");
}

function randomHex(bytes: number) {
  const raw = crypto.getRandomValues(new Uint8Array(bytes));
  return Array.from(raw, b => b.toString(16).padStart(2, "0")).join("");
}

function randomSixDigitCode() {
  const ceiling = 0x1_0000_0000;
  const limit = ceiling - (ceiling % 1_000_000);
  let value: number;
  do { value = crypto.getRandomValues(new Uint32Array(1))[0]; } while (value >= limit);
  return String(value % 1_000_000).padStart(6, "0");
}

export function otpEmailContent(code: string, purpose: OtpPurpose, requestedLanguage: unknown = "en") {
  const language = serverLanguage(requestedLanguage);
  const action = purpose === "REGISTER" ? "otpRegister" : purpose === "VERIFY" ? "otpVerify" : "otpReset";
  const subject = serverText(purpose === "RESET" ? "email.otpSubjectReset" : "email.otpSubjectVerify", language);
  const text = [serverText("email.otpIntro", language, { code }), serverText(`email.${action}`, language),
    serverText("email.otpExpiry", language)].join(" ");
  const safeText = text.replace(/[&<>"']/g, character =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character]!);
  const html = `<div lang="${language}" dir="${language === "ur" ? "rtl" : "ltr"}" style="font-family:Arial,sans-serif;max-width:480px;margin:auto;padding:24px"><h1 style="color:#009c98">DoseBuddy</h1><p>${safeText}</p></div>`;
  return { subject, text, html };
}

async function mail(env: AuthConfig, email: string, code: string, purpose: OtpPurpose, language: unknown) {
  if (env.TEST_EMAIL_SENDER) return env.TEST_EMAIL_SENDER(email, code, purpose);
  await sendEmail(env, { to: email, ...otpEmailContent(code, purpose, language) });
}

async function rateLimit(db: AuthDb, env: AuthConfig, scope: string, identifier: string, limit: number) {
  const hash = await hmac(env.OTP_HMAC_SECRET || "", `${scope}:${identifier}`);
  const windowStart = new Date(Math.floor(Date.now() / 3_600_000) * 3_600_000).toISOString().slice(0, 19).replace("T", " ");
  await db.query(`INSERT INTO auth_otp_rate_limits(scope,identifier_hash,window_start,request_count)
    VALUES(?,?,?,1) ON DUPLICATE KEY UPDATE request_count=request_count+1`, [scope, hash, windowStart]);
  const [rows] = await db.query("SELECT request_count FROM auth_otp_rate_limits WHERE scope=? AND identifier_hash=? AND window_start=?", [scope, hash, windowStart]);
  return Number(rows[0]?.request_count || 0) <= limit;
}

export async function recordOtpProbe(db: AuthDb, env: AuthConfig, email: string, ip: string) {
  await db.beginTransaction();
  try {
    await rateLimit(db, env, "EMAIL", email, 5);
    await rateLimit(db, env, "IP", ip, 20);
    await db.commit();
  } catch (error) { await db.rollback(); throw error; }
}

export async function issueOtp(db: AuthDb, env: AuthConfig, email: string, purpose: OtpPurpose, ip: string,
  requestId = crypto.randomUUID(), language: unknown = "en") {
  const code = randomSixDigitCode();
  const codeHash = await hmac(env.OTP_HMAC_SECRET || "", `${purpose}:${email}:${code}`);
  let phase = "database_begin";
  let transactionOpen = false;
  try {
    await db.beginTransaction();
    transactionOpen = true;
    phase = "database_rate_limit";
    const emailAllowed = await rateLimit(db, env, "EMAIL", email, 5);
    const ipAllowed = await rateLimit(db, env, "IP", ip, 20);
    phase = "database_challenge_read";
    const [rows] = await db.query("SELECT id, last_sent_at FROM auth_otp_challenges WHERE email=? AND purpose=? FOR UPDATE", [email, purpose]);
    const recent = rows[0]?.last_sent_at && Date.now() - new Date(rows[0].last_sent_at).getTime() < 60_000;
    if (!emailAllowed || !ipAllowed || recent) { phase = "database_commit"; await db.commit(); transactionOpen = false; return { limited: true }; }
    phase = "database_challenge_write";
    await db.query(`INSERT INTO auth_otp_challenges(email,purpose,otp_hash,expires_at,last_sent_at,attempt_count,verified_at,ticket_hash,ticket_expires_at)
      VALUES(?,?,?,UTC_TIMESTAMP(3)+INTERVAL 5 MINUTE,UTC_TIMESTAMP(3),0,NULL,NULL,NULL)
      ON DUPLICATE KEY UPDATE otp_hash=VALUES(otp_hash),created_at=UTC_TIMESTAMP(3),expires_at=VALUES(expires_at),last_sent_at=VALUES(last_sent_at),attempt_count=0,verified_at=NULL,ticket_hash=NULL,ticket_expires_at=NULL`, [email, purpose, codeHash]);
    phase = "database_commit";
    await db.commit();
    transactionOpen = false;
  } catch (error) {
    if (transactionOpen) {
      try { await db.rollback(); }
      catch (rollbackError) { logOtpFailure(env, purpose, "database_rollback", rollbackError, requestId); }
    }
    logOtpFailure(env, purpose, phase, error, requestId);
    throw error;
  }
  try {
    await mail(env, email, code, purpose, language);
    if (!env.TEST_EMAIL_SENDER)
      console.info("[Auth OTP]", JSON.stringify({ requestId, provider: selectedEmailProvider(env), purpose, phase: "smtp_delivery", category: "accepted", stage: selectedEmailProvider(env) === "gmail" ? "data_acceptance" : undefined, smtpCode: selectedEmailProvider(env) === "gmail" ? 250 : undefined }));
  }
  catch (error) {
    logOtpFailure(env, purpose, "smtp_delivery", error, requestId);
    // Gmail or Resend may have accepted the message before the response was lost.
    // Keep that exact challenge usable; a replacement send could duplicate mail.
    if (error instanceof MailDeliveryError && error.category === "uncertain") throw error;
    try { await db.query("UPDATE auth_otp_challenges SET otp_hash=NULL,expires_at=UTC_TIMESTAMP(3) WHERE email=? AND purpose=? AND otp_hash=?", [email, purpose, codeHash]); }
    catch (cleanupError) { logOtpFailure(env, purpose, "database_cleanup", cleanupError); throw cleanupError; }
    throw error;
  }
  return { limited: false };
}

export async function consumeOtp(db: AuthDb, env: AuthConfig, email: string, purpose: OtpPurpose, code: string) {
  const submittedHash = await hmac(env.OTP_HMAC_SECRET || "", `${purpose}:${email}:${code}`);
  const [rows] = await db.query("SELECT * FROM auth_otp_challenges WHERE email=? AND purpose=? FOR UPDATE", [email, purpose]);
  const row = rows[0];
  if (!row || !row.otp_hash || row.verified_at || Number(row.attempt_count) >= 5 || new Date(row.expires_at).getTime() <= Date.now()) return false;
  // Compare hashes using WebCrypto rather than a variable-time string comparison.
  const expected = Uint8Array.from(row.otp_hash.match(/../g).map((s: string) => parseInt(s, 16)));
  const actual = Uint8Array.from(submittedHash.match(/../g)!.map((s: string) => parseInt(s, 16)));
  let difference = expected.length ^ actual.length;
  for (let i = 0; i < expected.length; i++) difference |= expected[i] ^ actual[i];
  const equal = difference === 0;
  if (!equal) { await db.query("UPDATE auth_otp_challenges SET attempt_count=attempt_count+1 WHERE id=?", [row.id]); return false; }
  await db.query("UPDATE auth_otp_challenges SET otp_hash=NULL,verified_at=UTC_TIMESTAMP(3) WHERE id=?", [row.id]);
  return true;
}

export async function createRegistrationTicket(db: AuthDb, env: AuthConfig, email: string) {
  const ticket = randomHex(32);
  await db.query("UPDATE auth_otp_challenges SET ticket_hash=?,ticket_expires_at=UTC_TIMESTAMP(3)+INTERVAL 20 MINUTE WHERE email=? AND purpose='REGISTER' AND verified_at IS NOT NULL", [await hmac(env.OTP_HMAC_SECRET || "", `REGISTER:${email}:${ticket}`), email]);
  return ticket;
}

export async function validRegistrationTicket(db: AuthDb, env: AuthConfig, email: string, ticket: string) {
  const hash = await hmac(env.OTP_HMAC_SECRET || "", `REGISTER:${email}:${ticket}`);
  const [rows] = await db.query("SELECT id FROM auth_otp_challenges WHERE email=? AND purpose='REGISTER' AND ticket_hash=? AND verified_at IS NOT NULL AND ticket_expires_at>UTC_TIMESTAMP(3) FOR UPDATE", [email, hash]);
  if (!rows.length) return false;
  await db.query("UPDATE auth_otp_challenges SET ticket_hash=NULL WHERE id=?", [rows[0].id]);
  return true;
}

export async function verifyGoogle(env: AuthConfig, token: string): Promise<GoogleIdentity> {
  if (env.TEST_GOOGLE_VERIFIER) return env.TEST_GOOGLE_VERIFIER(token);
  if (!env.GOOGLE_CLIENT_ID) throw new Error("Google sign-in is not configured");
  return verifyGoogleToken(token, env.GOOGLE_CLIENT_ID, googleKeys);
}

export async function verifyGoogleToken(token: string, clientId: string, keys: JWTVerifyGetKey): Promise<GoogleIdentity> {
  const { payload } = await jwtVerify(token, keys, { audience: clientId, issuer: ["accounts.google.com", "https://accounts.google.com"], algorithms: ["RS256"] });
  if (payload.email_verified !== true || !payload.sub || !normalizedEmail(payload.email)) throw new Error("Google identity is not verified");
  return { sub: payload.sub, email: normalizedEmail(payload.email)!, name: String(payload.name || payload.email).slice(0, 100) };
}
