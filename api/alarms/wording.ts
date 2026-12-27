// What a message about alarms says, in the language of its channel. A mail or a
// chat gets one text about everything there is to tell; a webhook gets one
// alarm at a time, as data.
import { sentence, serverMessage, type Language } from "@contracts/server-texts";
import { tzOffsetMs } from "@contracts/tz";
import type { AlarmNotification } from "@db/schema";
import type { Message } from "./channels";
import type { LocatedAlarm } from "./located";

export interface Told {
  kind: AlarmNotification["kind"];
  about: LocatedAlarm;
}

const SEVERITY = { info: "Information", warning: "Warning", critical: "Critical" } as const;
const RANK = { critical: 0, warning: 1, info: 2 } as const;

/** Date and time as the clocks at the site show it. */
export function clockAt(at: Date, timezone: string | null, lang: Language): string {
  const zone = timezone ?? "UTC";
  const [date, time] = new Date(at.getTime() + tzOffsetMs(zone, at)).toISOString().split("T");
  return `${lang === "mk" ? date.split("-").reverse().join(".") : date} ${time.slice(0, 5)} (${zone})`;
}

function headline({ kind, about: { alarm } }: Told, lang: Language): string {
  const what = [serverMessage(alarm.message, lang)];
  // One that ended before the message about it went out is over, whatever the
  // message was to be about.
  if (alarm.status === "resolved") return sentence(alarm.resolvedBy === null ? "Over: {}" : "Closed: {}", what, lang);
  return sentence(kind === "escalation" ? "Nobody has reacted: {}" : "Alarm: {}", what, lang);
}

/** Everything about one alarm, a line for each. */
function details({ about: a }: Told, lang: Language, withOrg: boolean): string[] {
  const { alarm } = a;
  const line = (template: string, value: string | null): string[] => (value ? [sentence(template, [value], lang)] : []);
  return [
    ...(alarm.meterId !== null ? line("Device: {}", a.meterName) : line("Gateway: {}", a.gatewayName)),
    ...line("Site: {}", a.siteName),
    ...(withOrg ? line("Organization: {}", a.orgName) : []),
    ...line("Severity: {}", serverMessage(SEVERITY[alarm.severity], lang)),
    ...line("Since: {}", clockAt(alarm.triggeredAt, a.timezone, lang)),
    ...(alarm.resolvedAt ? line("Until: {}", clockAt(alarm.resolvedAt, a.timezone, lang)) : []),
    ...(alarm.resolvedBy !== null ? line("Closed by: {}", a.resolvedByName) : []),
  ];
}

/** The same in one line, for a message about several. */
function inShort({ about: a }: Told, lang: Language, withOrg: boolean): string {
  const { alarm } = a;
  const from = clockAt(alarm.triggeredAt, a.timezone, lang);
  return [withOrg ? a.orgName : null, a.siteName, alarm.meterId !== null ? a.meterName : a.gatewayName, serverMessage(SEVERITY[alarm.severity], lang), from]
    .filter(Boolean)
    .join(" · ");
}

function data({ kind, about: a }: Told, text: string): Record<string, unknown> {
  const { alarm } = a;
  return {
    kind,
    // Chat programs that take a webhook show this.
    text,
    alarmId: alarm.id,
    message: alarm.message,
    severity: alarm.severity,
    status: alarm.status,
    value: alarm.value,
    threshold: alarm.threshold,
    meterId: alarm.meterId,
    meterName: a.meterName,
    gatewayId: alarm.gatewayId,
    siteId: a.siteId,
    siteName: a.siteName,
    triggeredAt: alarm.triggeredAt.toISOString(),
    resolvedAt: alarm.resolvedAt?.toISOString() ?? null,
    at: new Date().toISOString(),
  };
}

export interface Style {
  lang: Language;
  /** For a channel that hears about every organisation. */
  withOrg: boolean;
  /** No longer than this; what does not fit is counted. */
  maxLength: number;
}

/** One message about all of these, the worst first. */
export function compose(told: Told[], { lang, withOrg, maxLength }: Style): Message {
  const page = process.env.PUBLIC_URL?.trim();
  const link = page ? [`${new URL(page).origin}/alarms`] : [];
  const all = [...told].sort(
    (a, b) => RANK[a.about.alarm.severity] - RANK[b.about.alarm.severity] || a.about.alarm.triggeredAt.getTime() - b.about.alarm.triggeredAt.getTime(),
  );
  const first = headline(all[0], lang);
  if (all.length === 1) {
    const text = [first, "", ...details(all[0], lang, withOrg), ...(link.length > 0 ? ["", ...link] : [])].join("\n");
    return { subject: first, text, json: data(all[0], text) };
  }
  const blocks: string[] = [];
  let room = maxLength - 200; // for what stands at the end
  for (const one of all) {
    const block = `${headline(one, lang)}\n${inShort(one, lang, withOrg)}`;
    room -= block.length + 2;
    if (room < 0 && blocks.length > 0) break;
    blocks.push(block);
  }
  const more = all.length - blocks.length;
  const text = [...blocks, ...(more > 0 ? [sentence("… and {} more", [more], lang)] : []), ...link].join("\n\n");
  return { subject: sentence("{} (and {} more)", [first, all.length - 1], lang), text, json: data(all[0], text) };
}
