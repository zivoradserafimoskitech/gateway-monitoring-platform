import { createContext, useContext, useState, type ReactNode } from "react";
import { en, type Dictionary } from "./en";
import { mk } from "./mk";

export type Lang = "en" | "mk";
const dictionaries: Record<Lang, Dictionary> = { en, mk };

interface I18nCtx {
  lang: Lang;
  setLang: (l: Lang) => void;
  t: Dictionary;
}

const KEY = "enertrek-lang";

/** What was chosen here before, else the first of these that the browser speaks. */
function preferred(): Lang {
  try {
    const saved = localStorage.getItem(KEY);
    if (saved === "en" || saved === "mk") return saved;
  } catch {
    // Storage out of reach, as in a sandboxed frame: nothing is kept there.
  }
  const spoken = navigator.languages.map((l) => l.slice(0, 2).toLowerCase());
  return spoken.find((l): l is Lang => l === "en" || l === "mk") ?? "en";
}

const Ctx = createContext<I18nCtx>({ lang: "en", setLang: () => {}, t: en });

/** For screen readers and hyphenation, and for fmt(), fmtTime() and
 *  inLanguageOfPage(): before anything is drawn in it, as an effect would come
 *  after that, and leave numbers and messages in the language before. */
function speak(lang: Lang): Lang {
  document.documentElement.lang = lang;
  return lang;
}

export function LanguageProvider({ children }: { children: ReactNode }) {
  const [lang, setLangState] = useState(() => speak(preferred()));
  const setLang = (l: Lang) => {
    setLangState(speak(l));
    try {
      localStorage.setItem(KEY, l);
    } catch {
      // See above: it holds until the page is closed.
    }
  };
  return <Ctx.Provider value={{ lang, setLang, t: dictionaries[lang] }}>{children}</Ctx.Provider>;
}

/** For what is not a component. */
export const dictionaryOfPage = (): Dictionary => dictionaries[document.documentElement.lang as Lang] ?? en;

export function useI18n() {
  return useContext(Ctx);
}
