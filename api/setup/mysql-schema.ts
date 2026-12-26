// Bringing a MySQL/TiDB database to the current schema, whatever state it is in.
//
// There were two documented paths and nothing that chose between them: a new
// database needed `db:push` by hand, an existing one needed the migration
// runner, and the production compose file did neither — so its first start met
// an empty database and every query failed. This is the one step that runs
// before the app, decides which case it is in, and says so.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import type { Connection, RowDataPacket } from "mysql2/promise";
import { splitMysql } from "./statements";

/** Tables every version of this schema has had. */
const OUR_TABLES = ["users", "gateways", "meters"];
/** Recorded while the snapshot is being applied, removed when it is complete. */
export const SNAPSHOT_MARKER = "__snapshot_in_progress";

export type DbState = "empty" | "interrupted" | "ours" | "foreign";

/**
 * What kind of database is this?
 *
 * "foreign" is the case worth having: pointing DATABASE_URL at the wrong
 * database must stop here, not add seventy tables to somebody else's.
 */
export function classify(tables: string[], recorded: string[]): DbState {
  const has = new Set(tables);
  const known = tables.filter((t) => t !== "schema_migrations");
  if (recorded.includes(SNAPSHOT_MARKER)) return "interrupted";
  if (known.length === 0) return "empty";
  return OUR_TABLES.every((t) => has.has(t)) ? "ours" : "foreign";
}

export function checksum(body: string): string {
  return createHash("sha256").update(body).digest("hex");
}

export interface MigrationFile {
  file: string;
  body: string;
  checksum: string;
}

export function readMigrations(dir: string): MigrationFile[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".sql"))
    .sort()
    .map((file) => {
      const body = readFileSync(path.join(dir, file), "utf8");
      return { file, body, checksum: checksum(body) };
    });
}

/**
 * Which files still have to run. Throws when an applied file has changed since:
 * the deployed schema and the repository have then diverged, and guessing which
 * one is right is how data gets lost.
 */
export function pendingMigrations(files: MigrationFile[], applied: Map<string, string>): MigrationFile[] {
  return files.filter((f) => {
    const seen = applied.get(f.file);
    if (seen === undefined) return true;
    if (seen !== f.checksum) {
      throw new Error(
        `${f.file} was already applied but its contents changed ` +
          `(recorded ${seen.slice(0, 12)}, now ${f.checksum.slice(0, 12)}). ` +
          "Write a new migration instead of editing an applied one.",
      );
    }
    return false;
  });
}

/** table → columns, read out of the generated CREATE TABLE snapshot. */
export function snapshotColumns(snapshot: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const stmt of splitMysql(snapshot)) {
    const m = /^CREATE TABLE `([^`]+)` \(([\s\S]*)\)$/i.exec(stmt);
    if (!m) continue;
    const cols = [...m[2].matchAll(/^\s*`([^`]+)` /gm)].map((c) => c[1]);
    out.set(m[1], cols);
  }
  return out;
}

const alreadyThere = (e: unknown) => {
  const err = e as { errno?: number; message?: string };
  // 1050 table exists, 1060 duplicate column, 1061 duplicate key NAME. Not
  // 1062: a duplicate VALUE under a new unique index is a real problem.
  return [1050, 1060, 1061].includes(err.errno ?? 0) || /already exists|Duplicate (column|key) name/i.test(err.message ?? "");
};

async function rows<T>(c: Connection, sql: string, args: unknown[] = []): Promise<T[]> {
  const [r] = await c.query<RowDataPacket[]>(sql, args);
  return r as unknown as T[];
}

async function runAll(c: Connection, statements: string[], log: (m: string) => void): Promise<void> {
  for (const stmt of statements) {
    try {
      await c.query(stmt);
    } catch (e) {
      if (alreadyThere(e)) {
        log(`  already present: ${stmt.slice(0, 70).replace(/\s+/g, " ")}`);
        continue;
      }
      throw new Error(`${e instanceof Error ? e.message : e}\n  in: ${stmt.slice(0, 200)}`);
    }
  }
}

export interface MysqlSetupResult {
  state: DbState;
  applied: string[];
}

export async function setupMysqlSchema(
  c: Connection,
  opts: { snapshotFile: string; migrationsDir: string; dryRun?: boolean; log?: (m: string) => void },
): Promise<MysqlSetupResult> {
  const log = opts.log ?? console.log;
  // Two replicas starting together must not both create the schema. The lock is
  // per server, so it is named after the database it protects.
  const [{ db }] = await rows<{ db: string | null }>(c, "select database() as db");
  if (!db) throw new Error("DATABASE_URL names no database");
  const lock = `volttrade-schema:${db}`.slice(0, 64);
  const [{ ok }] = await rows<{ ok: number | null }>(c, "select get_lock(?, 120) as ok", [lock]);
  if (ok !== 1) throw new Error("another setup is running against this database (waited 120 s)");
  try {
    const tables = (
      await rows<{ t: string }>(c, "select table_name as t from information_schema.tables where table_schema = ? and table_type = 'BASE TABLE'", [db])
    ).map((r) => r.t);
    const files = readMigrations(opts.migrationsDir);
    const hasLedger = tables.includes("schema_migrations");
    const applied = new Map(
      hasLedger
        ? (await rows<{ filename: string; checksum: string }>(c, "select filename, checksum from schema_migrations")).map((r) => [
            r.filename,
            r.checksum,
          ])
        : [],
    );
    const state = classify(tables, [...applied.keys()]);
    if (state === "foreign") {
      throw new Error(
        `database "${db}" already holds ${tables.length} tables and none of them are this platform's — ` +
          "check DATABASE_URL, nothing was changed",
      );
    }
    const fresh = state === "empty" || state === "interrupted";
    const todo = fresh ? files : pendingMigrations(files, applied);
    if (opts.dryRun) {
      if (fresh) log(`would create the full schema from ${opts.snapshotFile}`);
      else for (const f of todo) log(`pending: ${f.file}`);
      return { state, applied: [] };
    }

    await c.query(
      "CREATE TABLE IF NOT EXISTS schema_migrations (filename varchar(255) NOT NULL PRIMARY KEY, checksum char(64) NOT NULL, applied_at timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP)",
    );
    const record = (f: string, sum: string) =>
      c.query("insert into schema_migrations (filename, checksum) values (?, ?) on duplicate key update checksum = values(checksum)", [f, sum]);

    if (fresh) {
      const snapshot = readFileSync(opts.snapshotFile, "utf8");
      // MySQL commits each CREATE on its own, so a crash halfway leaves a
      // database with some of our tables — which would then be mistaken for an
      // existing installation. The marker says "not finished" until it is.
      await record(SNAPSHOT_MARKER, checksum(snapshot));
      log(state === "interrupted" ? "resuming an interrupted schema creation" : "empty database — creating the full schema");
      await runAll(c, splitMysql(snapshot), log);
      // The snapshot already contains what every migration did.
      for (const f of files) await record(f.file, f.checksum);
      await c.query("delete from schema_migrations where filename = ?", [SNAPSHOT_MARKER]);
    } else {
      for (const f of todo) {
        log(`applying ${f.file}`);
        await runAll(c, splitMysql(f.body), log);
        await record(f.file, f.checksum);
      }
    }

    const missing = await missingColumns(c, db, readFileSync(opts.snapshotFile, "utf8"));
    if (missing.length > 0) {
      throw new Error(`the schema is incomplete after setup, missing: ${missing.join(", ")}`);
    }
    return { state, applied: fresh ? ["full schema"] : todo.map((f) => f.file) };
  } finally {
    await c.query("select release_lock(?)", [lock]).catch(() => undefined);
  }
}

/** Columns the code expects and the database does not have, as "table.column". */
export async function missingColumns(c: Connection, db: string, snapshot: string): Promise<string[]> {
  const have = new Set(
    (
      await rows<{ t: string; col: string }>(
        c,
        "select table_name as t, column_name as col from information_schema.columns where table_schema = ?",
        [db],
      )
    ).map((r) => `${r.t}.${r.col}`),
  );
  const missing: string[] = [];
  for (const [table, cols] of snapshotColumns(snapshot)) {
    for (const col of cols) if (!have.has(`${table}.${col}`)) missing.push(`${table}.${col}`);
  }
  return missing;
}
