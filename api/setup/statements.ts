// Splitting .sql files into statements.
//
// Every place that applies a .sql file used to do this its own way, and two of
// them were wrong: the demo image and the CI job deleted each LINE containing
// drizzle's `--> statement-breakpoint` marker. drizzle writes that marker at the
// END of a statement's line, so for one-line statements — every CREATE INDEX —
// the statement went with it. A fresh demo or CI database came up with 1 of its
// 70 indexes, `telemetry (meter_id, ts)` not among them.
//
// One splitter, used by all of them, and tested.

const BREAKPOINT = "--> statement-breakpoint";

/** Drop whole-line comments. The marker is not a comment and must survive. */
function withoutCommentLines(sql: string): string {
  return sql
    .split("\n")
    .filter((line) => {
      const t = line.trim();
      return !t.startsWith("--") || t.startsWith(BREAKPOINT);
    })
    .join("\n");
}

const tidy = (s: string) => s.trim().replace(/;\s*$/, "").trim();

/**
 * MySQL files: generated snapshots carry drizzle's marker, hand-written
 * migrations end each statement with a semicolon at the end of a line.
 */
export function splitMysql(sql: string): string[] {
  const body = withoutCommentLines(sql);
  const parts = body.includes(BREAKPOINT) ? body.split(BREAKPOINT) : body.split(/;[ \t]*$/m);
  return parts.map(tidy).filter(Boolean);
}

/**
 * Postgres/Timescale files, one statement at a time. Sending the whole file as
 * one query would wrap it in an implicit transaction, and
 * refresh_continuous_aggregate() refuses to run inside one.
 */
export function splitPostgres(sql: string): string[] {
  // Trailing `-- comment` after code is removed too: one of them could contain
  // a semicolon and cut a statement in half.
  const body = withoutCommentLines(sql)
    .split("\n")
    .map((l) => l.replace(/\s--\s.*$/, ""))
    .join("\n");
  return body.split(";").map(tidy).filter(Boolean);
}
