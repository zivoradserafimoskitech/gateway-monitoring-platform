// The ways to reach people: mail, Telegram, an address that takes JSON. What an
// address of each looks like, how it is shown, and how something is sent there.
import { z } from "zod";
import { BlockedEgressError, parseEgressUrl, request, type Answer } from "../lib/egress";
import { MailNotConfiguredError, sendMail } from "../lib/mailer";
import { isPermanent } from "../webhooks/retry";
import type { NotificationChannel } from "@db/schema";

export type ChannelType = NotificationChannel["type"];

/** What goes to one channel at once. Mail and Telegram take a text, which may
 *  be about several alarms; a webhook takes one alarm at a time, as JSON. */
export interface Message {
  subject: string;
  text: string;
  json: Record<string, unknown>;
}

export type Outcome =
  | { sent: true }
  | {
      sent: false;
      error: string;
      /** The same again would be refused again. */
      permanent: boolean;
      /** The receiver has said when to come back. */
      retryAfterMs?: number;
      /** The receiver has a new address, and has said which. */
      movedTo?: string;
    };

// ─── Telegram addresses ──────────────────────────────────────────────────────
// "<bot token>:<chat id>". The token itself contains a colon, so the separator
// is the LAST one.
export interface TelegramTarget {
  token: string;
  chatId: string;
}

const TELEGRAM_BOT_TOKEN = /^\d{6,}:[A-Za-z0-9_-]{30,}$/;
// Numeric chat/group id (groups are negative) or a public @channelname.
const TELEGRAM_CHAT_ID = /^(-?\d{1,20}|@[A-Za-z][A-Za-z0-9_]{4,31})$/;

export function parseTelegramTarget(target: string): TelegramTarget | null {
  const sep = target.lastIndexOf(":");
  if (sep <= 0 || sep === target.length - 1) return null;
  const token = target.slice(0, sep);
  const chatId = target.slice(sep + 1);
  if (!TELEGRAM_BOT_TOKEN.test(token)) return null;
  if (!TELEGRAM_CHAT_ID.test(chatId)) return null;
  return { token, chatId };
}

/** What is wrong with an address, or null. */
export function wrongTarget(type: ChannelType, target: string): string | null {
  if (target.length > 1000) return "The address is too long (1000 characters at most)";
  if (type === "email") return z.email().safeParse(target).success ? null : "This is not an email address";
  if (type === "telegram") {
    return parseTelegramTarget(target) ? null : "For Telegram, give <bot token>:<chat id>, like 123456789:AA…xyz:-1001234567890";
  }
  try {
    parseEgressUrl(target);
    return null;
  } catch (e) {
    return e instanceof BlockedEgressError ? e.message : "Give the full address, starting with https://";
  }
}

/** An address as it is shown to people. Whoever has a bot token can write as
 *  the bot, and the path of a webhook is all that protects it: they go in and
 *  do not come out again. */
export function shownTarget(type: ChannelType, target: string): string {
  if (type === "email") return target;
  if (type === "telegram") {
    const t = parseTelegramTarget(target);
    return t ? `${t.token.split(":")[0]}:… → ${t.chatId}` : "…";
  }
  return URL.canParse(target) ? `${new URL(target).origin}/…` : "…";
}

// ─── Sending ─────────────────────────────────────────────────────────────────

const failed = (error: string, permanent: boolean, more: { retryAfterMs?: number; movedTo?: string } = {}): Outcome => ({
  sent: false,
  error,
  permanent,
  ...more,
});

const byAnswer = (res: Answer, why = `HTTP ${res.status}`, more: { retryAfterMs?: number; movedTo?: string } = {}): Outcome =>
  res.status >= 200 && res.status < 300
    ? { sent: true }
    : failed(why, isPermanent(res.status), { ...(res.retryAfterMs !== null ? { retryAfterMs: res.retryAfterMs } : {}), ...more });

const JSON_TYPE = { "content-type": "application/json" };

async function toWebhook(target: string, message: Message): Promise<Outcome> {
  return byAnswer(await request(target, { headers: JSON_TYPE, body: JSON.stringify(message.json) }));
}

/** Telegram refuses anything longer. */
const TELEGRAM_MAX = 4096;

async function toTelegram(target: string, message: Message): Promise<Outcome> {
  const parsed = parseTelegramTarget(target);
  if (!parsed) return failed("the address is not <bot token>:<chat id>", true);
  const base = process.env.TELEGRAM_API_URL || "https://api.telegram.org";
  const text = message.text.length > TELEGRAM_MAX ? `${message.text.slice(0, TELEGRAM_MAX - 1)}…` : message.text;
  const res = await request(`${base}/bot${parsed.token}/sendMessage`, {
    headers: JSON_TYPE,
    body: JSON.stringify({ chat_id: parsed.chatId, text, link_preview_options: { is_disabled: true } }),
  });
  let said: { description?: string; parameters?: { retry_after?: number; migrate_to_chat_id?: number } } = {};
  try {
    said = JSON.parse(res.body) as typeof said;
  } catch {
    // Something in between has answered; the status has to do.
  }
  const { retry_after: wait, migrate_to_chat_id: chat } = said.parameters ?? {};
  return byAnswer(res, `Telegram: ${said.description ?? `HTTP ${res.status}`}`, {
    ...(wait ? { retryAfterMs: wait * 1000 } : {}),
    // A group that becomes a supergroup gets another number.
    ...(chat ? { movedTo: `${parsed.token}:${chat}` } : {}),
  });
}

async function toMail(target: string, message: Message): Promise<Outcome> {
  try {
    await sendMail({ to: [target], subject: message.subject, text: message.text });
    return { sent: true };
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    if (e instanceof MailNotConfiguredError) return failed(error, true);
    // A 5xx is about this address or this message. Not about ours: a refused
    // password (EAUTH) is a setting, which somebody may be putting right.
    const { responseCode, code } = ((e as Error).cause ?? {}) as { responseCode?: number; code?: string };
    return failed(error, code !== "EAUTH" && responseCode !== undefined && responseCode >= 500);
  }
}

const SEND = { email: toMail, telegram: toTelegram, webhook: toWebhook } satisfies Record<ChannelType, unknown>;

export async function send(channel: Pick<NotificationChannel, "type" | "target">, message: Message): Promise<Outcome> {
  try {
    return await SEND[channel.type](channel.target, message);
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    // A name that leads nowhere may be a name service that does not answer; an
    // address that is not allowed stays so.
    return failed(error, e instanceof BlockedEgressError && !error.startsWith("There is no host"));
  }
}
