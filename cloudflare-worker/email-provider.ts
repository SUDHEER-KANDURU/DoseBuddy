import { MailDeliveryError, mailbox, sendGmailSmtp, validateGmailAddresses, type MailMessage, type SocketFactory } from "./gmail-smtp.ts";

export type EmailConfig = {
  EMAIL_PROVIDER?: string;
  EMAIL_PROVIDER_API_KEY?: string;
  EMAIL_FROM_ADDRESS?: string;
  GMAIL_SMTP_USERNAME?: string;
  GMAIL_SMTP_APP_PASSWORD?: string;
};

export function selectedEmailProvider(env: EmailConfig): "resend" | "gmail" | null {
  const value = env.EMAIL_PROVIDER === undefined ? "resend" : env.EMAIL_PROVIDER.trim().toLowerCase();
  return value === "resend" || value === "gmail" ? value : null;
}

export function emailProviderReady(env: EmailConfig): boolean {
  const from = env.EMAIL_FROM_ADDRESS && mailbox(env.EMAIL_FROM_ADDRESS);
  if (!from) return false;
  switch (selectedEmailProvider(env)) {
    case "resend": return Boolean(env.EMAIL_PROVIDER_API_KEY?.trim());
    case "gmail": return Boolean(env.GMAIL_SMTP_USERNAME?.trim().toLowerCase() === from.address.toLowerCase() && env.GMAIL_SMTP_APP_PASSWORD?.trim());
    default: return false;
  }
}

export async function sendEmail(env: EmailConfig, message: Omit<MailMessage, "from">,
  options: { fetcher?: typeof fetch; connect?: SocketFactory; loadConnect?: () => Promise<SocketFactory> } = {}): Promise<void> {
  if (!emailProviderReady(env)) throw new MailDeliveryError("configuration");
  const mail = { ...message, from: env.EMAIL_FROM_ADDRESS! };
  if (selectedEmailProvider(env) === "gmail") {
    const credentials = { username: env.GMAIL_SMTP_USERNAME!, appPassword: env.GMAIL_SMTP_APP_PASSWORD! };
    validateGmailAddresses(credentials, mail);
    let connect = options.connect;
    if (!connect) {
      try { connect = options.loadConnect ? await options.loadConnect() : (await import("cloudflare:sockets")).connect; }
      catch {
        console.error("[Email] Gmail SMTP socket transport unavailable");
        throw new MailDeliveryError("connection", undefined, "socket_module");
      }
    }
    await sendGmailSmtp(credentials, mail, connect);
    return;
  }
  try {
    const response = await (options.fetcher || fetch)("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${env.EMAIL_PROVIDER_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({ from: mail.from, to: [mail.to], subject: mail.subject, text: mail.text, html: mail.html })
    });
    if (!response.ok) throw new MailDeliveryError(response.status === 429 || response.status >= 500 ? "temporary" : "permanent", response.status);
  } catch (error) {
    if (error instanceof MailDeliveryError) throw error;
    // A failed HTTP connection may still have reached the provider. Never switch providers automatically.
    throw new MailDeliveryError("uncertain");
  }
}
