// How an event is told on the page: its kind, how a command ended, what else
// there is to say. What it was is told by contracts/events.ts, as in the REST
// interface.
import type { Outputs } from "@/providers/trpc";
import { useI18n } from "@/i18n";
import { inLanguageOfPage } from "@/i18n/server-messages";
import { eventText } from "@contracts/events";

/** As they come from the server. */
export type Event = Outputs["events"]["list"]["events"][number];

export function useEventWords() {
  const { t, lang } = useI18n();
  const w = t.events;
  return {
    nameOf: ({ kind, what }: Event): string => (kind === "automatic" ? w.names.automatic : w.names[what.type]),
    textOf: (e: Event): string => eventText(e, lang),
    deviceOf: ({ device }: Event): string | null => device && (device.name ?? w.deleted.replace("{id}", String(device.id))),
    /** How a command ended. */
    outcomeOf: ({ what }: Event): string | null =>
      what.type !== "command" && what.type !== "stop" ? null : w.outcomes[what.status],
    /** What else there is to say; `all`: also what only matters to who looks for
     *  it, like the register that was written. */
    remarkOf: ({ what }: Event, all = false): string | null => {
      if (what.type === "state") return what.tooMany ? w.tooMany : null;
      if (what.type === "command" || what.type === "stop") return what.detail && (all || what.status === "failed" || what.status === "refused") ? inLanguageOfPage(what.detail) : null;
      return "suppressed" in what && what.suppressed ? `${t.alarms.nobodyCalled} ${inLanguageOfPage(what.suppressed)}` : null;
    },
  };
}
