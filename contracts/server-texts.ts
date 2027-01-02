// What the server says in English, in another language. In contracts/ because
// both sides say it: the page shows the server's answers in the language of
// whoever reads them, and the server itself writes mails and messages.
//
// What a catalogue does not know is given back as it came.
import { alarmTexts as mkAlarms } from "./alarm-texts.mk";
import { inputs as mkInputs, messages as mk, things as mkThings } from "./server-texts.mk";
import { stateTexts as mkStates } from "./state-texts.mk";

/** What the interface and the messages exist in. */
export const LANGUAGES = ["en", "mk"] as const;
export type Language = (typeof LANGUAGES)[number];

interface Catalogue {
  exact: Record<string, string>;
  patterns: Array<{ match: RegExp; text: string }>;
}

const catalogue = (all: Record<string, string>): Catalogue => ({
  exact: all,
  // The one with the most words of its own first: "{} not found" would
  // otherwise take what a longer message says better.
  patterns: Object.entries(all)
    .filter(([en]) => en.includes("{}"))
    .sort(([a], [b]) => b.length - a.length)
    .map(([en, text]) => ({
      match: new RegExp(`^${en.split("{}").map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("(.+)")}$`, "s"),
      text,
    })),
});

const catalogues: Partial<Record<string, Catalogue>> = {
  mk: catalogue({ ...mkStates, ...mkThings, ...mkInputs, ...mk, ...mkAlarms }),
};

/** A measurement standing by itself: "253.4 V" is written "253,4 V". */
const MEASURED = /^-?\d+\.\d+( [^\s\d]\S*)?$/;

export function serverMessage(text: string, lang: string): string {
  const c = catalogues[lang];
  if (!c) return text;
  if (Object.hasOwn(c.exact, text)) return c.exact[text];
  if (MEASURED.test(text)) return text.replace(".", ",");

  // Several in one answer.
  const parts = text.split("; ");
  const said = parts.length > 1 ? parts.map((s) => serverMessage(s, lang)) : [];
  if (said.length > 0 && said.every((s, i) => s !== parts[i])) return said.join("; ");

  for (const p of c.patterns) {
    const m = p.match.exec(text);
    if (m) {
      let i = 1;
      return p.text.replace(/\{\}/g, () => serverMessage(m[i++], lang));
    }
  }
  if (said.length > 0) return said.join("; ");
  // "host: …", "activePowerSetpointKw = 0: …": what it is about stays.
  const about = /^([^:]+: )(.+)$/s.exec(text);
  return about ? about[1] + serverMessage(about[2], lang) : text;
}

/** A sentence with something filled in: each {} with the next of `parts`,
 *  which are in that language already. */
export function sentence(template: string, parts: Array<string | number>, lang: string): string {
  const c = catalogues[lang];
  let i = 0;
  return (c && Object.hasOwn(c.exact, template) ? c.exact[template] : template).replace(/\{\}/g, () => String(parts[i++]));
}
