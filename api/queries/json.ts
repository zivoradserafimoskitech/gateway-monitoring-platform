/** What a json column holds. Some databases, and queries written by hand on
 *  others, give it back as text. */
export function parseJson<T>(v: unknown): T | null {
  if (v === null || v === undefined) return null;
  return (typeof v === "string" ? JSON.parse(v) : v) as T;
}
