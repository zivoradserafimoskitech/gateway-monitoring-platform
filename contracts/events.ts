// What has happened, as one list: states of devices, alarms and what became of
// them, commands of people and of the platform itself. The page, its CSV file
// and the REST interface say the same about each.
import { readable } from "./alarm-texts";
import type { ControlSource } from "./ems";
import type { StateNow } from "./profiles";
import { sentence, serverMessage } from "./server-texts";

/** "automatic": a command of the platform's own accord. */
export const EVENT_KINDS = ["state", "alarm", "command", "automatic"] as const;
export type EventKind = (typeof EVENT_KINDS)[number];

export interface StateChanged {
  type: "state";
  metric: string;
  /** In English, as all the texts here: `eventText` says it otherwise. */
  name: string;
  was: number;
  value: number;
  /** The number counts bits: several states can be there at a time. */
  bits: boolean;
  /** States that begin and that end with this, in the words of the profile. */
  come: StateNow[];
  gone: StateNow[];
  /** Nothing more was put down about it on that day. */
  tooMany: boolean;
}

export interface AlarmEvent {
  /** "closed" by a person, "over" by itself. */
  type: "raised" | "acknowledged" | "over" | "closed";
  alarmId: number;
  severity: "info" | "warning" | "critical";
  message: string;
  /** Why nobody was called. */
  suppressed: string | null;
}

/** "sent": there is no answer yet. "failed": the device did not confirm it.
 *  "refused": the platform did not send it, for the reason in `detail`. */
export type Outcome = "sent" | "ok" | "failed" | "refused";

export interface CommandGiven {
  type: "command";
  key: string;
  name: string;
  value: number;
  unit: string;
  /** Why the platform gave it; null: somebody wanted this value. */
  source: ControlSource | null;
  status: Outcome;
  detail: string | null;
}

export interface StopEvent {
  /** The emergency stop, and the end of it. */
  type: "stop" | "release";
  reason: string | null;
  status: Outcome;
  detail: string | null;
}

export interface PlantEvent {
  /** Its place among all of them: the `cursor` for what was before it. */
  id: string;
  at: Date;
  kind: EventKind;
  /** null: it is about a gateway, or about the platform. name = null: the device
   *  has been deleted. */
  device: { id: number; name: string | null } | null;
  gateway: { id: number; name: string } | null;
  site: { id: number; name: string; timezone: string } | null;
  organization: { id: number; name: string } | null;
  what: StateChanged | AlarmEvent | CommandGiven | StopEvent;
  /** The person who did it. */
  by: string | null;
}

function stateText({ name, was, value, bits, come, gone }: StateChanged, lang: string): string {
  const what = serverMessage(name, lang);
  /** By its number when the profile has no words for it. */
  const said = (states: StateNow[]): string =>
    states.map(({ code, text }) => (text !== null ? serverMessage(text, lang) : bits ? sentence("bit {}", [code], lang) : code)).join(", ");
  if (bits && come.length > 0) {
    const now = `${what}: ${said(come)}`;
    return gone.length > 0 ? sentence("{}; no longer: {}", [now, said(gone)], lang) : now;
  }
  if (bits && gone.length > 0) return sentence("{}, no longer: {}", [what, said(gone)], lang);
  // The bare numbers, when its profile does not know this state any more.
  return sentence("{}: {} (before: {})", [what, said(come) || value, said(gone) || was], lang);
}

/** What happened, in one sentence. Where, when and who are beside it. */
export function eventText({ what }: Pick<PlantEvent, "what">, lang: string): string {
  switch (what.type) {
    case "state":
      return stateText(what, lang);
    case "command":
      return `${serverMessage(what.name, lang)}: ${serverMessage(readable(what.value, what.unit), lang)}`;
    case "stop":
      return what.reason ? sentence("Emergency stop: {}", [what.reason], lang) : sentence("Emergency stop", [], lang);
    case "release":
      return sentence("Emergency stop released", [], lang);
    default:
      return serverMessage(what.message, lang);
  }
}
