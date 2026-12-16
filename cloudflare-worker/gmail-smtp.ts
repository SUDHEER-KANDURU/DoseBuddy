type Socket = {
  opened: Promise<unknown>;
  readable: ReadableStream<Uint8Array>;
  writable: WritableStream<Uint8Array>;
  close(): Promise<void>;
};

export type SocketFactory = (address: { hostname: string; port: number }, options: { secureTransport: "on"; allowHalfOpen: false }) => Socket;
export type MailMessage = { from: string; to: string; subject: string; text: string; html?: string };
export type GmailCredentials = { username: string; appPassword: string };
export type SmtpStage = "configuration" | "socket_module" | "connect" | "tls_handshake" | "greeting" | "ehlo" |
  "authentication" | "mail_from" | "recipient" | "data_command" | "data_submission" | "data_acceptance" | "quit";

export class MailDeliveryError extends Error {
  readonly category: "configuration" | "unsupported-address" | "connection" | "timeout" | "protocol" | "authentication" | "sender" | "recipient" | "temporary" | "permanent" | "uncertain";
  readonly smtpCode?: number;
  stage?: SmtpStage;
  constructor(category: MailDeliveryError["category"], smtpCode?: number, stage?: SmtpStage) {
    super(category === "uncertain" ? "Email acceptance could not be confirmed"
      : category === "unsupported-address" ? "This email address is not supported by Gmail SMTP"
      : "Email delivery is unavailable");
    this.category = category;
    this.smtpCode = smtpCode;
    this.stage = stage;
  }
}
class SmtpTimeoutError extends Error {}

const encoder = new TextEncoder();
const addressPattern = /^[^\s@<>\x00-\x1f\x7f]+@[^\s@<>\x00-\x1f\x7f]+\.[^\s@<>\x00-\x1f\x7f]+$/;
export const SMTP_TOTAL_TIMEOUT_MS = 30_000;

export function mailbox(value: string): { address: string; display: string } | null {
  const match = /^(?:(.+?)\s*<([^<>]+)>|([^<>]+))$/.exec(value.trim());
  if (!match) return null;
  const address = (match[2] || match[3]).trim();
  const display = (match[1] || "").trim();
  if (value.length > 320 || !addressPattern.test(address) || /[\r\n\x00-\x1f\x7f<>]/.test(display)) return null;
  return { address, display };
}

function base64(value: string): string {
  const bytes = encoder.encode(value);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function encodedHeader(value: string): string {
  if (/[\r\n\x00-\x1f\x7f]/.test(value)) throw new MailDeliveryError("configuration");
  if (value.length <= 60 && /^[\x20-\x7e]*$/.test(value)) return value;
  const words: string[] = [];
  let chunk = "";
  let bytes = 0;
  // 45 UTF-8 bytes produce 60 Base64 characters; the full encoded word stays below 75.
  for (const character of value) {
    const width = encoder.encode(character).length;
    if (bytes + width > 45) { words.push(`=?UTF-8?B?${base64(chunk)}?=`); chunk = ""; bytes = 0; }
    chunk += character;
    bytes += width;
  }
  if (chunk) words.push(`=?UTF-8?B?${base64(chunk)}?=`);
  return words.join("\r\n ");
}

function mimePart(contentType: string, value: string): string {
  const encoded = base64(value);
  const lines = encoded.match(/.{1,76}/g) || [""];
  return `Content-Type: ${contentType}; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${lines.join("\r\n")}`;
}

export function formatMessage(message: MailMessage): string {
  const from = mailbox(message.from), to = mailbox(message.to);
  if (!from || !to) throw new MailDeliveryError("configuration");
  const fromHeader = from.display ? `${encodedHeader(from.display)} <${from.address}>` : `<${from.address}>`;
  const headers = `Date: ${new Date().toUTCString()}\r\nFrom: ${fromHeader}\r\nTo: <${to.address}>\r\nSubject: ${encodedHeader(message.subject)}\r\nMIME-Version: 1.0\r\n`;
  if (!message.html) return `${headers}${mimePart("text/plain", message.text)}\r\n`;
  const boundary = `dosebuddy-${crypto.randomUUID()}`;
  return `${headers}Content-Type: multipart/alternative; boundary="${boundary}"\r\n\r\n` +
    `--${boundary}\r\n${mimePart("text/plain", message.text)}\r\n` +
    `--${boundary}\r\n${mimePart("text/html", message.html)}\r\n` +
    `--${boundary}--\r\n`;
}

export function dotStuff(message: string): string {
  const normalized = message.replace(/\r?\n/g, "\r\n");
  return normalized.replace(/(^|\r\n)\./g, "$1..");
}

function bounded<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new SmtpTimeoutError()), ms); });
  return Promise.race([promise, timeout]).finally(() => { if (timer) clearTimeout(timer); });
}

class Deadline {
  private readonly end: number;
  constructor(totalMs: number) { this.end = performance.now() + totalMs; }
  remaining(): number {
    const value = this.end - performance.now();
    if (value <= 0) throw new SmtpTimeoutError();
    return value;
  }
  run<T>(operation: () => Promise<T>, perOperationMs: number): Promise<T> {
    const remaining = Math.min(perOperationMs, this.remaining());
    if (remaining <= 0) throw new SmtpTimeoutError();
    return bounded(operation(), remaining);
  }
}

class Replies {
  private buffer = "";
  private decoder = new TextDecoder();
  private reader: ReadableStreamDefaultReader<Uint8Array>;
  private deadline: Deadline;
  constructor(reader: ReadableStreamDefaultReader<Uint8Array>, deadline: Deadline) { this.reader = reader; this.deadline = deadline; }
  async next(): Promise<{ code: number; lines: string[] }> {
    const replyDeadline = performance.now() + 5_000;
    const lines: string[] = [];
    let code: number | undefined;
    while (lines.length < 40 && this.buffer.length < 16_384) {
      this.deadline.remaining();
      const end = this.buffer.indexOf("\r\n");
      if (end >= 0) {
        const line = this.buffer.slice(0, end);
        this.buffer = this.buffer.slice(end + 2);
        const match = /^(\d{3})([ -])(.*)$/.exec(line);
        if (!match || (code !== undefined && code !== Number(match[1]))) throw new MailDeliveryError("protocol");
        code = Number(match[1]);
        lines.push(match[3]);
        if (match[2] === " ") return { code, lines };
        continue;
      }
      const remaining = replyDeadline - performance.now();
      if (remaining <= 0) throw new SmtpTimeoutError();
      const chunk = await this.deadline.run(() => this.reader.read(), remaining);
      if (chunk.done || !chunk.value) throw new MailDeliveryError("protocol");
      this.buffer += this.decoder.decode(chunk.value, { stream: true });
    }
    throw new MailDeliveryError("protocol");
  }
}

function rejectReply(code: number, category: MailDeliveryError["category"]): never {
  if (code >= 400 && code < 500) throw new MailDeliveryError("temporary", code);
  if (code >= 500 && code < 600) throw new MailDeliveryError(category === "authentication" ? "authentication" : "permanent", code);
  throw new MailDeliveryError("protocol", code);
}

function challenge(lines: string[], expected: string): boolean {
  if (lines.length !== 1) return false;
  try { return atob(lines[0].trim()) === expected; } catch { return false; }
}

export function validateGmailAddresses(credentials: GmailCredentials, message: MailMessage): { from: string; to: string } {
  const from = mailbox(message.from), to = mailbox(message.to);
  if (!from || !to || !mailbox(credentials.username) || credentials.username.trim().toLowerCase() !== from.address.toLowerCase() || !credentials.appPassword) {
    throw new MailDeliveryError("configuration");
  }
  if (/[^\x00-\x7f]/.test(from.address + to.address + credentials.username)) throw new MailDeliveryError("unsupported-address");
  return { from: from.address, to: to.address };
}

export async function sendGmailSmtp(credentials: GmailCredentials, message: MailMessage, connect: SocketFactory,
  options: { totalTimeoutMs?: number } = {}): Promise<void> {
  const { from, to } = validateGmailAddresses(credentials, message);
  const formatted = formatMessage(message);
  const deadline = new Deadline(options.totalTimeoutMs ?? SMTP_TOTAL_TIMEOUT_MS);
  let socket: Socket | undefined;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let writer: WritableStreamDefaultWriter<Uint8Array> | undefined;
  let connected = false;
  let dataStarted = false;
  let accepted = false;
  let stage: SmtpStage = "connect";
  try {
    socket = connect({ hostname: "smtp.gmail.com", port: 465 }, { secureTransport: "on", allowHalfOpen: false });
    await deadline.run(() => socket!.opened, 7_000);
    connected = true;
    reader = socket.readable.getReader();
    writer = socket.writable.getWriter();
    const replies = new Replies(reader, deadline);
    const command = async (value: string) => deadline.run(() => writer!.write(encoder.encode(`${value}\r\n`)), 3_000);
    const expect = async (expected: number, category: MailDeliveryError["category"]) => {
      const reply = await replies.next();
      if (reply.code !== expected) rejectReply(reply.code, category);
      return reply;
    };
    stage = "greeting";
    await expect(220, "protocol");
    stage = "ehlo";
    await command("EHLO dosebuddy.invalid");
    const ehlo = await expect(250, "protocol");
    if (!ehlo.lines.some(line => /^AUTH(?:[ =]|$)/i.test(line) && /(?:^|\s)LOGIN(?:\s|$)/i.test(line))) throw new MailDeliveryError("protocol");
    stage = "authentication";
    await command("AUTH LOGIN");
    const userPrompt = await expect(334, "authentication");
    if (!challenge(userPrompt.lines, "Username:")) throw new MailDeliveryError("protocol");
    await command(base64(credentials.username));
    const passwordPrompt = await expect(334, "authentication");
    if (!challenge(passwordPrompt.lines, "Password:")) throw new MailDeliveryError("protocol");
    await command(base64(credentials.appPassword.replace(/\s/g, "")));
    await expect(235, "authentication");
    stage = "mail_from";
    await command(`MAIL FROM:<${from}>`);
    await expect(250, "sender");
    stage = "recipient";
    await command(`RCPT TO:<${to}>`);
    const recipient = await replies.next();
    if (recipient.code !== 250 && recipient.code !== 251) rejectReply(recipient.code, "recipient");
    stage = "data_command";
    await command("DATA");
    await expect(354, "protocol");
    stage = "data_submission";
    await deadline.run(() => {
      dataStarted = true;
      return writer!.write(encoder.encode(`${dotStuff(formatted)}.\r\n`));
    }, 5_000);
    stage = "data_acceptance";
    await expect(250, "permanent");
    accepted = true;
    stage = "quit";
    try { await command("QUIT"); await deadline.run(() => replies.next(), 2_000); } catch { /* Gmail accepted the message already. */ }
  } catch (error) {
    // Workers resolves TCP and implicit TLS together. Classify a TLS failure only
    // when the socket error explicitly identifies it; otherwise keep "connect".
    if (stage === "connect" && error instanceof Error && /\b(?:tls|ssl|certificate|handshake)\b/i.test(error.message))
      stage = "tls_handshake";
    if (dataStarted && !accepted && !(error instanceof MailDeliveryError && error.smtpCode !== undefined && error.smtpCode >= 400 && error.smtpCode < 600)) {
      throw new MailDeliveryError("uncertain", undefined, stage);
    }
    if (error instanceof MailDeliveryError) { error.stage ||= stage; throw error; }
    if (error instanceof SmtpTimeoutError) throw new MailDeliveryError("timeout", undefined, stage);
    throw new MailDeliveryError(connected ? "protocol" : "connection", undefined, stage);
  } finally {
    if (socket) { try { await bounded(socket.close(), 1_000); } catch { /* best effort */ } }
    try { writer?.releaseLock(); } catch { /* best effort */ }
    try { reader?.releaseLock(); } catch { /* best effort */ }
  }
}
