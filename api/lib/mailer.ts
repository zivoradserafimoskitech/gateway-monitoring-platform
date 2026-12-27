// Outbound mail: alarm notifications, scheduled reports, invitations.
//
//   EMAIL_TRANSPORT=log              → written to the server log, nothing leaves
//                                      the box (dev/test, or a deliberate choice)
//   SMTP_URL=smtp://user:pass@host   → SMTP by URL
//   SMTP_HOST/PORT/USER/PASS         → SMTP by separate variables
//
// With none of them, sendMail THROWS. It used to fall back to the log and
// report success, and nodemailer itself was an optional package that no image
// installed — so every deployment "sent" its alarm mail into a log file.
import nodemailer, { type Transporter } from "nodemailer";

export interface MailAttachment {
  filename: string;
  content: Buffer;
}

export interface MailResult {
  transport: "log" | "smtp";
  detail: string;
}

export class MailNotConfiguredError extends Error {
  constructor() {
    super("email is not configured — set SMTP_URL or SMTP_HOST (or EMAIL_TRANSPORT=log to only log it)");
  }
}

/** The mail server said no, or nothing at all. */
export class MailFailedError extends Error {}

// Without these a mail server that accepts the connection and then says nothing
// holds the caller for nodemailer's defaults: two minutes to connect, ten for a
// silent socket. The alarm path waits on this.
const TIMEOUTS = { connectionTimeout: 10_000, greetingTimeout: 10_000, socketTimeout: 30_000 };

function smtpOptions(env: NodeJS.ProcessEnv): { key: string; create: () => Transporter } | null {
  if (env.SMTP_URL) {
    const url = env.SMTP_URL;
    return { key: url, create: () => nodemailer.createTransport({ url, ...TIMEOUTS }) };
  }
  if (env.SMTP_HOST) {
    const port = Number.parseInt(env.SMTP_PORT || "587", 10);
    const opts = {
      host: env.SMTP_HOST,
      port,
      secure: port === 465,
      auth: env.SMTP_USER ? { user: env.SMTP_USER, pass: env.SMTP_PASS ?? "" } : undefined,
    };
    return { key: JSON.stringify(opts), create: () => nodemailer.createTransport({ ...opts, ...TIMEOUTS }) };
  }
  return null;
}

/** Can this installation deliver mail (or has it chosen to only log it)? */
export function mailMode(env: NodeJS.ProcessEnv = process.env): "smtp" | "log" | "none" {
  if (env.EMAIL_TRANSPORT === "log") return "log";
  return smtpOptions(env) ? "smtp" : "none";
}

let cached: { key: string; transport: Transporter } | null = null;

function smtp(): Transporter | null {
  const opts = smtpOptions(process.env);
  if (!opts) return null;
  if (cached?.key !== opts.key) {
    cached?.transport.close();
    cached = { key: opts.key, transport: opts.create() };
  }
  return cached.transport;
}

export async function sendMail(opts: {
  to: string[];
  subject: string;
  text: string;
  attachments?: MailAttachment[];
}): Promise<MailResult> {
  const attachments = opts.attachments ?? [];
  const attachDesc = attachments.map((a) => `${a.filename} (${a.content.length} B)`).join(", ") || "none";
  if (process.env.EMAIL_TRANSPORT === "log") {
    console.log(`[mailer] LOG TRANSPORT to=${opts.to.join(",")} subject="${opts.subject}" attachments=${attachDesc}\n${opts.text}`);
    return { transport: "log", detail: "log transport" };
  }
  const transport = smtp();
  if (!transport) throw new MailNotConfiguredError();
  try {
    await transport.sendMail({
      from: process.env.SMTP_FROM || "volttrade-cloud@localhost",
      to: opts.to.join(", "),
      subject: opts.subject,
      text: opts.text,
      attachments: attachments.map((a) => ({ filename: a.filename, content: a.content })),
    });
  } catch (err) {
    throw new MailFailedError(err instanceof Error ? err.message : String(err), { cause: err });
  }
  console.log(`[mailer] smtp sent to=${opts.to.join(",")} subject="${opts.subject}" attachments=${attachDesc}`);
  return { transport: "smtp", detail: `smtp → ${opts.to.join(", ")}` };
}
