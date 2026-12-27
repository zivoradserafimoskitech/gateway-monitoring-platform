/** A number as people type it: "0,25" is as good as "0.25". NaN for anything
 *  that is not one number, an empty field included. */
export function readNumber(text: string): number {
  const s = text.trim();
  return s === "" ? NaN : Number(s.replace(",", "."));
}

/** A whole number between two bounds, as typed; null for anything else. */
export function readWhole(text: string, min: number, max: number): number | null {
  const n = readNumber(text);
  return Number.isInteger(n) && n >= min && n <= max ? n : null;
}
