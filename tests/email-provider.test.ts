import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { emailProviderReady, selectedEmailProvider, sendEmail } from "../cloudflare-worker/email-provider.ts";
import { dotStuff, formatMessage, MailDeliveryError, sendGmailSmtp, type SocketFactory } from "../cloudflare-worker/gmail-smtp.ts";
import worker from "../cloudflare-worker/index.ts";
import { consumeOtp, issueOtp } from "../cloudflare-worker/auth-upgrade.ts";

const gmail = { username: "sender@example.com", appPassword: "dummy app password" };
const message = { from: "DoseBuddy <sender@example.com>", to: "patient@example.com", subject: "Your code", text: "Your code is 123456.", html: "<p>Your code is 123456.</p>" };

test("deployment variables explicitly select a ready Gmail sender when its secret is present", () => {
  const config = JSON.parse(readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8"));
  assert.equal(config.vars.EMAIL_PROVIDER, "gmail");
  assert.equal(config.vars.EMAIL_FROM_ADDRESS, config.vars.GMAIL_SMTP_USERNAME);
  assert.equal(emailProviderReady({ ...config.vars, GMAIL_SMTP_APP_PASSWORD: "disposable-test-secret" }), true);
  assert.equal(emailProviderReady(config.vars), false, "a missing secret never reports email as available");
});

function smtpServer(options: { rejectAt?: string; code?: number; closeAfterData?: boolean; noGreeting?: boolean; noFinalReply?: boolean; stallAt?: string; stallWriteAt?: string } = {}) {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const writes: string[] = [];
  let closed = false;
  const reply = (value: string) => controller.enqueue(new TextEncoder().encode(value));
  const readable = new ReadableStream<Uint8Array>({ start(value) { controller = value; if (!options.noGreeting) reply("220 smtp.gmail.com ESMTP ready\r\n"); } });
  const writable = new WritableStream<Uint8Array>({
    write(chunk) {
      const value = new TextDecoder().decode(chunk);
      writes.push(value);
      const isData = value.startsWith("Date:");
      const phase = isData ? "DATA_BODY" : value.startsWith("EHLO") ? "EHLO" : value.startsWith("AUTH LOGIN") ? "AUTH"
        : value.startsWith("MAIL FROM") ? "MAIL" : value.startsWith("RCPT TO") ? "RCPT" : value === "DATA\r\n" ? "DATA" : value.startsWith("QUIT") ? "QUIT"
        : value.startsWith(btoa("sender@example.com")) ? "USER" : value.startsWith(btoa("dummyapppassword")) ? "PASS" : "UNKNOWN";
      if (options.stallWriteAt === phase) return new Promise<void>(() => {});
      if (options.stallAt === phase) return;
      if (options.rejectAt === phase) {
        reply(`${options.code || 550} rejected\r\n`);
        return;
      }
      if (phase === "EHLO") { reply("250-smtp.gmail.com Hello\r\n250-AUTH LOGIN "); reply("PLAIN\r\n250 SIZE 35882577\r\n"); }
      else if (phase === "AUTH") reply(`334 ${btoa("Username:")}\r\n`);
      else if (phase === "USER") reply(`334 ${btoa("Password:")}\r\n`);
      else if (phase === "PASS") reply("235 2.7.0 Accepted\r\n");
      else if (phase === "MAIL" || phase === "RCPT") reply("250 2.1.0 OK\r\n");
      else if (phase === "DATA") reply("354 Enter mail\r\n");
      else if (phase === "DATA_BODY") { if (options.closeAfterData) controller.close(); else if (!options.noFinalReply) reply("250 2.0.0 Accepted\r\n"); }
      else if (phase === "QUIT") reply("221 Goodbye\r\n");
    }
  });
  const connect: SocketFactory = (_address, options) => {
    assert.deepEqual(options, { secureTransport: "on", allowHalfOpen: false });
    return { opened: Promise.resolve(), readable, writable, close: async () => { closed = true; } };
  };
  return { connect, writes, get closed() { return closed; } };
}

test("provider selection keeps Resend as default and requires explicit valid Gmail configuration", () => {
  assert.equal(selectedEmailProvider({}), "resend");
  assert.equal(selectedEmailProvider({ EMAIL_PROVIDER: "gmail" }), "gmail");
  assert.equal(selectedEmailProvider({ EMAIL_PROVIDER: "invalid" }), null);
  assert.equal(selectedEmailProvider({ EMAIL_PROVIDER: " " }), null);
  assert.equal(emailProviderReady({ EMAIL_FROM_ADDRESS: message.from, EMAIL_PROVIDER_API_KEY: "test" }), true);
  assert.equal(emailProviderReady({ EMAIL_PROVIDER: "gmail", EMAIL_FROM_ADDRESS: message.from, GMAIL_SMTP_USERNAME: gmail.username, GMAIL_SMTP_APP_PASSWORD: gmail.appPassword }), true);
  for (const omitted of ["GMAIL_SMTP_USERNAME", "GMAIL_SMTP_APP_PASSWORD", "EMAIL_FROM_ADDRESS"] as const) {
    const config: Record<string, string> = { EMAIL_PROVIDER: "gmail", EMAIL_FROM_ADDRESS: message.from, GMAIL_SMTP_USERNAME: gmail.username, GMAIL_SMTP_APP_PASSWORD: gmail.appPassword };
    delete config[omitted];
    assert.equal(emailProviderReady(config), false);
  }
  assert.equal(emailProviderReady({ EMAIL_PROVIDER: "gmail", EMAIL_FROM_ADDRESS: "other@example.com", GMAIL_SMTP_USERNAME: gmail.username, GMAIL_SMTP_APP_PASSWORD: gmail.appPassword }), false);
  assert.equal(emailProviderReady({ EMAIL_PROVIDER: "bad", EMAIL_FROM_ADDRESS: message.from, EMAIL_PROVIDER_API_KEY: "test" }), false);
});

test("default Resend provider receives the original OTP content without calling SMTP", async () => {
  let calls = 0;
  await sendEmail({ EMAIL_FROM_ADDRESS: message.from, EMAIL_PROVIDER_API_KEY: "dummy" }, message, {
    fetcher: async (_url, init) => {
      calls++;
      assert.equal(JSON.parse(String(init?.body)).text, message.text);
      assert.equal(JSON.parse(String(init?.body)).html, message.html);
      return new Response(null, { status: 200 });
    }
  });
  assert.equal(calls, 1);
});

test("Gmail sends one ordered SMTP exchange and closes the socket", async () => {
  const server = smtpServer();
  await sendGmailSmtp(gmail, message, server.connect);
  assert.deepEqual(server.writes.slice(0, 8).map(value => value.split(" ", 1)[0].trim()),
    ["EHLO", "AUTH", btoa("sender@example.com"), btoa("dummyapppassword"), "MAIL", "RCPT", "DATA", "Date:"]);
  assert.match(server.writes[7], /\r\n\.\r\n$/);
  assert.match(server.writes[7], /Content-Type: multipart\/alternative;/);
  assert.equal(server.writes[8], "QUIT\r\n");
  assert.equal(server.closed, true);
});

test("MIME body is UTF-8, CRLF terminated and dot-stuffed without header injection", () => {
  const formatted = formatMessage({ ...message, subject: "Vérification", text: "Café\n.second line", html: undefined });
  assert.match(formatted, /Subject: =\?UTF-8\?B\?/);
  assert.match(formatted, /Content-Transfer-Encoding: base64\r\n\r\n/);
  assert.equal(/(?<!\r)\n/.test(formatted), false);
  assert.equal(dotStuff("one\r\n.two\r\n"), "one\r\n..two\r\n");
  assert.throws(() => formatMessage({ ...message, subject: "safe\r\nBcc: attacker@example.com" }), MailDeliveryError);
});

test("Gmail rejects authentication, recipient and DATA failures without retrying", async () => {
  for (const [phase, code, category, stage] of [["PASS", 535, "authentication", "authentication"], ["RCPT", 550, "permanent", "recipient"], ["DATA_BODY", 451, "temporary", "data_acceptance"]] as const) {
    const server = smtpServer({ rejectAt: phase, code });
    await assert.rejects(sendGmailSmtp(gmail, message, server.connect), (error: unknown) => error instanceof MailDeliveryError && error.category === category && error.smtpCode === code && error.stage === stage);
    assert.equal(server.closed, true);
    assert.equal(server.writes.filter(value => value.startsWith("Date:")).length, phase === "DATA_BODY" ? 1 : 0);
  }
});

test("lost response after DATA remains uncertain and never triggers a second submission", async () => {
  const server = smtpServer({ closeAfterData: true });
  await assert.rejects(sendGmailSmtp(gmail, message, server.connect), (error: unknown) => error instanceof MailDeliveryError && error.category === "uncertain" && error.stage === "data_acceptance");
  assert.equal(server.writes.filter(value => value.startsWith("Date:")).length, 1);
  assert.equal(server.closed, true);
});

test("connection failure is sanitized and never starts SMTP", async () => {
  const connect: SocketFactory = () => { throw new Error("private socket details"); };
  await assert.rejects(sendGmailSmtp(gmail, message, connect), (error: unknown) => error instanceof MailDeliveryError && error.category === "connection" && error.stage === "connect" && !error.message.includes("private"));
});

test("Gmail selection never calls Resend and rejects a sender that differs from the login", async () => {
  let requests = 0;
  const server = smtpServer();
  await sendEmail({ EMAIL_PROVIDER: "gmail", EMAIL_FROM_ADDRESS: message.from, GMAIL_SMTP_USERNAME: gmail.username, GMAIL_SMTP_APP_PASSWORD: gmail.appPassword }, message,
    { connect: server.connect, fetcher: async () => { requests++; return new Response(null, { status: 200 }); } });
  assert.equal(requests, 0);
  await assert.rejects(sendGmailSmtp(gmail, { ...message, from: "wrong@example.com" }, server.connect), (error: unknown) => error instanceof MailDeliveryError && error.category === "configuration");
});

test("temporary SMTP rate limits and permanent sender rejection are classified without raw replies", async () => {
  const limited = smtpServer({ rejectAt: "MAIL", code: 421 });
  await assert.rejects(sendGmailSmtp(gmail, message, limited.connect), (error: unknown) => error instanceof MailDeliveryError && error.category === "temporary" && error.smtpCode === 421);
  const rejected = smtpServer({ rejectAt: "MAIL", code: 550 });
  await assert.rejects(sendGmailSmtp(gmail, message, rejected.connect), (error: unknown) => error instanceof MailDeliveryError && error.category === "permanent" && error.smtpCode === 550 && !error.message.includes("rejected"));
  assert.equal(limited.closed && rejected.closed, true);
});

test("TLS opening failure closes the socket and exposes no internals", async () => {
  let closed = false;
  const connect: SocketFactory = () => ({ opened: Promise.reject(new Error("certificate path details")), readable: new ReadableStream(), writable: new WritableStream(), close: async () => { closed = true; } });
  await assert.rejects(sendGmailSmtp(gmail, message, connect), (error: unknown) => error instanceof MailDeliveryError && error.category === "connection" && error.stage === "tls_handshake" && !error.message.includes("certificate"));
  assert.equal(closed, true);
});

test("SMTP greeting timeout is bounded and cleans up the socket", async () => {
  const server = smtpServer({ noGreeting: true });
  await assert.rejects(sendGmailSmtp(gmail, message, server.connect), (error: unknown) => error instanceof MailDeliveryError && error.category === "timeout");
  assert.equal(server.closed, true);
  assert.equal(server.writes.length, 0);
});

test("timeout after DATA is uncertain and sends the message only once", async () => {
  const server = smtpServer({ noFinalReply: true });
  await assert.rejects(sendGmailSmtp(gmail, message, server.connect), (error: unknown) => error instanceof MailDeliveryError && error.category === "uncertain");
  assert.equal(server.writes.filter(value => value.startsWith("Date:")).length, 1);
  assert.equal(server.closed, true);
});

test("authentication initiation rejects incomplete or unsupported provider configuration before database access", async () => {
  const request = () => new Request("https://dosebuddy.test/api/auth/registration/start", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: "patient@example.com" })
  });
  for (const env of [
    { OTP_HMAC_SECRET: "test", EMAIL_PROVIDER: "gmail", EMAIL_FROM_ADDRESS: message.from, GMAIL_SMTP_USERNAME: gmail.username },
    { OTP_HMAC_SECRET: "test", EMAIL_PROVIDER: "other", EMAIL_FROM_ADDRESS: message.from, EMAIL_PROVIDER_API_KEY: "dummy" }
  ]) {
    const response = await worker.fetch(request(), env as any);
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { message: "Email verification is temporarily unavailable" });
  }
});

test("Gmail rejects internationalized and malformed addresses before opening a socket; Resend selection is unchanged", async () => {
  let opened = 0;
  const connect: SocketFactory = () => { opened++; throw new Error("unexpected socket"); };
  for (const to of ["tést@example.com", "patient@उदाहरण.test"]) {
    await assert.rejects(sendGmailSmtp(gmail, { ...message, to }, connect), (error: unknown) => error instanceof MailDeliveryError && error.category === "unsupported-address");
  }
  for (const to of ["bad address", "patient@example.com\r\nRCPT TO:<other@example.com>"]) {
    await assert.rejects(sendGmailSmtp(gmail, { ...message, to }, connect), (error: unknown) => error instanceof MailDeliveryError && error.category === "configuration");
  }
  assert.equal(opened, 0);
  let loaded = 0;
  await assert.rejects(sendEmail({ EMAIL_PROVIDER: "gmail", EMAIL_FROM_ADDRESS: message.from, GMAIL_SMTP_USERNAME: gmail.username, GMAIL_SMTP_APP_PASSWORD: gmail.appPassword },
    { ...message, to: "tést@example.com" }, { loadConnect: async () => { loaded++; return connect; } }),
  (error: unknown) => error instanceof MailDeliveryError && error.category === "unsupported-address");
  assert.equal(loaded, 0);
  await sendEmail({ EMAIL_FROM_ADDRESS: message.from, EMAIL_PROVIDER_API_KEY: "dummy" }, { ...message, to: "tést@example.com" },
    { fetcher: async () => new Response(null, { status: 200 }) });
  const route = await worker.fetch(new Request("https://dosebuddy.test/api/auth/registration/start", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: "tést@example.com" })
  }), { OTP_HMAC_SECRET: "test", EMAIL_PROVIDER: "gmail", EMAIL_FROM_ADDRESS: message.from,
    GMAIL_SMTP_USERNAME: gmail.username, GMAIL_SMTP_APP_PASSWORD: gmail.appPassword } as any);
  assert.equal(route.status, 400);
  assert.deepEqual(await route.json(), { message: "Gmail email verification supports ASCII email addresses only" });
});

test("long ASCII and Unicode sender names fold into valid MIME encoded words", () => {
  for (const display of ["Long Sender ".repeat(15), "DoseBuddy स्वास्थ्य ".repeat(12)]) {
    const formatted = formatMessage({ ...message, from: `${display}<sender@example.com>` });
    const fromHeader = formatted.split("\r\nTo: ")[0].slice(formatted.indexOf("From: ") + 6);
    const words = [...fromHeader.matchAll(/=\?UTF-8\?B\?([A-Za-z0-9+/=]+)\?=/g)];
    assert.ok(words.length > 1);
    assert.ok(words.every(word => word[0].length <= 75));
    assert.match(fromHeader, /\r\n /);
    const decoded = words.map(word => new TextDecoder().decode(Uint8Array.from(atob(word[1]), c => c.charCodeAt(0)))).join("");
    assert.equal(decoded, display.trim());
  }
  assert.match(formatMessage(message), /From: DoseBuddy <sender@example\.com>/);
});

test("socket-module load failures are sanitized before SMTP begins", async () => {
  await assert.rejects(sendEmail({ EMAIL_PROVIDER: "gmail", EMAIL_FROM_ADDRESS: message.from, GMAIL_SMTP_USERNAME: gmail.username, GMAIL_SMTP_APP_PASSWORD: gmail.appPassword },
    message, { loadConnect: async () => { throw new Error("C:\\private\\module-path and secrets"); } }),
  (error: unknown) => error instanceof MailDeliveryError && error.category === "connection" && !error.message.includes("private"));
});

test("one shared deadline bounds the SMTP session before, during and after DATA", async () => {
  for (const [options, category, bodyCount] of [
    [{ stallAt: "EHLO" }, "timeout", 0],
    [{ stallWriteAt: "DATA_BODY" }, "uncertain", 1],
    [{ noFinalReply: true }, "uncertain", 1]
  ] as const) {
    const server = smtpServer(options);
    await assert.rejects(sendGmailSmtp(gmail, message, server.connect, { totalTimeoutMs: 150 }),
      (error: unknown) => error instanceof MailDeliveryError && error.category === category);
    assert.equal(server.writes.filter(value => value.startsWith("Date:")).length, bodyCount);
    assert.equal(server.closed, true);
  }
});

function otpMemoryDb() {
  const limits = new Map<string, number>();
  const challenge: any = { id: 1, otp_hash: null, expires_at: null, last_sent_at: null, attempt_count: 0, verified_at: null };
  const db: any = {
    beginTransaction: async () => {}, commit: async () => {}, rollback: async () => {},
    query: async (sql: string, values: any[] = []) => {
      if (sql.startsWith("INSERT INTO auth_otp_rate_limits")) {
        const key = values.join(":"); limits.set(key, (limits.get(key) || 0) + 1); return [{}, null];
      }
      if (sql.startsWith("SELECT request_count FROM auth_otp_rate_limits")) return [[{ request_count: limits.get(values.join(":")) || 0 }], null];
      if (sql.startsWith("SELECT id, last_sent_at FROM auth_otp_challenges")) return [challenge.last_sent_at ? [challenge] : [], null];
      if (sql.startsWith("INSERT INTO auth_otp_challenges")) {
        challenge.otp_hash = values[2]; challenge.expires_at = new Date(Date.now() + 300_000);
        challenge.last_sent_at = new Date(); challenge.attempt_count = 0; challenge.verified_at = null; return [{}, null];
      }
      if (sql.startsWith("UPDATE auth_otp_challenges SET otp_hash=NULL,expires_at")) {
        if (challenge.otp_hash === values[2]) { challenge.otp_hash = null; challenge.expires_at = new Date(0); }
        return [{}, null];
      }
      if (sql.startsWith("SELECT * FROM auth_otp_challenges")) return [[challenge], null];
      if (sql.startsWith("UPDATE auth_otp_challenges SET otp_hash=NULL,verified_at")) { challenge.otp_hash = null; challenge.verified_at = new Date(); return [{}, null]; }
      if (sql.startsWith("UPDATE auth_otp_challenges SET attempt_count")) { challenge.attempt_count++; return [{}, null]; }
      throw new Error(`Unexpected query: ${sql.slice(0, 55)}`);
    }
  };
  return { db, challenge };
}

test("a real OTP send passes the selected language to both Resend message variants", async () => {
  const { db } = otpMemoryDb();
  const originalFetch = globalThis.fetch;
  let delivered: any;
  try {
    globalThis.fetch = async (_url: any, options: any) => {
      delivered = JSON.parse(options.body);
      return new Response(null, { status: 200 });
    };
    const result = await issueOtp(db, {
      OTP_HMAC_SECRET: "test-hmac", EMAIL_PROVIDER: "resend", EMAIL_PROVIDER_API_KEY: "test-key",
      EMAIL_FROM_ADDRESS: "sender@example.com"
    }, "test@example.com", "REGISTER", "127.0.0.1", "test-request", "te");
    assert.equal(result.limited, false);
    assert.match(delivered.subject, /DoseBuddy/);
    assert.match(delivered.text, /5/);
    assert.match(delivered.html, /lang="te"/);
    assert.equal(delivered.text.match(/\b\d{6}\b/g)?.length, 1);
    assert.equal(delivered.html.match(/\b\d{6}\b/g)?.length, 1);
  } finally { globalThis.fetch = originalFetch; }
});

test("uncertain acceptance preserves the exact OTP, cooldown and expiry without retrying", async () => {
  const { db, challenge } = otpMemoryDb();
  let sent = 0;
  let deliveredCode = "";
  const env = { OTP_HMAC_SECRET: "local-test-hmac-key", TEST_EMAIL_SENDER: async (_email: string, code: string) => {
    sent++; deliveredCode = code; throw new MailDeliveryError("uncertain");
  } };
  await assert.rejects(issueOtp(db, env, "patient@example.com", "REGISTER", "127.0.0.1"),
    (error: unknown) => error instanceof MailDeliveryError && error.category === "uncertain");
  assert.ok(challenge.otp_hash);
  assert.equal((await issueOtp(db, env, "patient@example.com", "REGISTER", "127.0.0.1")).limited, true);
  assert.equal(sent, 1);
  assert.equal(await consumeOtp(db, env, "patient@example.com", "REGISTER", deliveredCode), true);

  const expired = otpMemoryDb();
  let expiredCode = "";
  const expiryEnv = { OTP_HMAC_SECRET: "local-test-hmac-key", TEST_EMAIL_SENDER: async (_email: string, code: string) => {
    expiredCode = code; throw new MailDeliveryError("uncertain");
  } };
  await assert.rejects(issueOtp(expired.db, expiryEnv, "expired@example.com", "REGISTER", "127.0.0.1"));
  expired.challenge.expires_at = new Date(Date.now() - 1);
  assert.equal(await consumeOtp(expired.db, expiryEnv, "expired@example.com", "REGISTER", expiredCode), false);
});

test("confirmed SMTP rejection invalidates the OTP challenge", async () => {
  const { db, challenge } = otpMemoryDb();
  let code = "";
  const env = { OTP_HMAC_SECRET: "local-test-hmac-key", TEST_EMAIL_SENDER: async (_email: string, value: string) => {
    code = value; throw new MailDeliveryError("permanent", 550);
  } };
  await assert.rejects(issueOtp(db, env, "rejected@example.com", "RESET", "127.0.0.1"));
  assert.equal(challenge.otp_hash, null);
  assert.equal(await consumeOtp(db, env, "rejected@example.com", "RESET", code), false);
});

test("database insertion failure rolls back and logs only a redacted phase", async () => {
  const { db, challenge } = otpMemoryDb();
  const originalQuery = db.query;
  let rolledBack = 0;
  db.rollback = async () => { rolledBack++; };
  db.query = async (sql: string, values: any[]) => {
    if (sql.startsWith("INSERT INTO auth_otp_challenges")) {
      const error = Object.assign(new Error("private patient@example.com and OTP 123456"), { code: "ER_NO_SUCH_TABLE" });
      throw error;
    }
    return originalQuery(sql, values);
  };
  const logs: string[] = [];
  const originalLog = console.error;
  console.error = (...args: unknown[]) => { logs.push(args.map(String).join(" ")); };
  try {
    await assert.rejects(issueOtp(db, { OTP_HMAC_SECRET: "private-hmac-secret", EMAIL_PROVIDER: "gmail" }, "patient@example.com", "REGISTER", "127.0.0.1"));
  } finally { console.error = originalLog; }
  assert.equal(rolledBack, 1);
  assert.equal(challenge.otp_hash, null);
  assert.match(logs.join(" "), /database_challenge_write/);
  assert.match(logs.join(" "), /ER_NO_SUCH_TABLE/);
  assert.doesNotMatch(logs.join(" "), /patient@example\.com|123456|private-hmac-secret/);
});

test("registration reports a confirmed SMTP failure and logs only a safe stage", async () => {
  const { db, challenge } = otpMemoryDb();
  db.end = async () => {};
  const originalQuery = db.query;
  db.query = async (sql: string, values: any[]) => sql.startsWith("SELECT id,language_code FROM users") ? [[], null] : originalQuery(sql, values);
  const logs: string[] = [];
  const originalLog = console.error;
  console.error = (...args: unknown[]) => { logs.push(args.map(String).join(" ")); };
  let response: Response;
  try {
    response = await worker.fetch(new Request("https://dosebuddy.test/api/auth/registration/start", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "patient@example.com" })
    }), {
      OTP_HMAC_SECRET: "private-hmac-secret", TEST_DB_FACTORY: () => db,
      TEST_EMAIL_SENDER: async () => { throw new MailDeliveryError("authentication", 535, "authentication"); }
    } as any);
  } finally { console.error = originalLog; }
  assert.equal(response!.status, 503);
  assert.deepEqual(await response!.json(), { message: "Email verification is temporarily unavailable. Please try again later." });
  assert.equal(challenge.otp_hash, null);
  assert.match(logs.join(" "), /"category":"authentication"/);
  assert.match(logs.join(" "), /"stage":"authentication"/);
  assert.doesNotMatch(logs.join(" "), /patient@example\.com|private-hmac-secret|otp_hash|AUTH LOGIN/);
});
