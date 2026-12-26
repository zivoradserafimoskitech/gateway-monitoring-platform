// What went wrong in the database, whoever reports it.

/**
 * MySQL/TiDB refused a row because a unique key already holds its value (1062).
 *
 * Drizzle wraps the driver's error since 0.44, so the code is on `cause`. A
 * check of the outer error alone was always false: an alarm that was already
 * open made the offline sweep stop half-way instead of being skipped.
 */
export function isDuplicateKey(err: unknown): boolean {
  for (let e = err as { code?: string; errno?: number; cause?: unknown } | null | undefined, depth = 0; e && depth < 5; depth++) {
    if (e.errno === 1062 || e.code === "ER_DUP_ENTRY") return true;
    e = e.cause as typeof e;
  }
  return false;
}
