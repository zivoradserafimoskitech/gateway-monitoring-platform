// What the server answers, in the language of the page. What a catalogue does
// not know is shown as it came.
import { inputs as mkInputs, messages as mk, things as mkThings } from "./server-messages.mk";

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
  mk: catalogue({ ...mkThings, ...mkInputs, ...mk }),
};

export function serverMessage(text: string, lang: string): string {
  const c = catalogues[lang];
  if (!c) return text;
  if (Object.hasOwn(c.exact, text)) return c.exact[text];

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

export const inLanguageOfPage = (text: string): string => serverMessage(text, document.documentElement.lang);
