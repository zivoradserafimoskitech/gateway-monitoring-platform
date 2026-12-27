// What the server answers, in the language of the page.
import { serverMessage } from "@contracts/server-texts";

export const inLanguageOfPage = (text: string): string => serverMessage(text, document.documentElement.lang);
