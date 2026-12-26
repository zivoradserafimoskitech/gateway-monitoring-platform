/** A number as people type it: "0,25" is as good as "0.25". NaN for anything
 *  that is not one number, an empty field included. */
export function readNumber(text: string): number {
  const s = text.trim();
  return s === "" ? NaN : Number(s.replace(",", "."));
}
