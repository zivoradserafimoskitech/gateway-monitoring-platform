// Bringing the TimescaleDB telemetry store to its current schema.
//
// The compose file mounted only 001_init.sql into the database's init
// directory, so 002 and 003 — which create the view every report older than 90
// days reads from — existed in the repository and nowhere else. Init scripts
// also run once, on an empty data directory, so there was no way to deliver a
// fourth one to a running installation.
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import type { Client } from "pg";
import { checksum, pendingMigrations, type MigrationFile } from "./mysql-schema";
import { splitPostgres } from "./statements";

export interface TimescaleFacts {
  hasTelemetry: boolean;
  /** Columns of telemetry_hourly_energy; empty when the view does not exist. */
  energyViewColumns: string[];
}

/**
 * Which files an installation that predates the ledger has already had.
 *
 * Getting this wrong in the generous direction destroys data: 002 and 003 begin
 * by dropping the hourly aggregate, and rebuilding it only reaches as far back
 * as the raw rows still do. Re-running them on a database that has them would
 * throw away every hour older than 90 days.
 */
export function baseline(files: string[], facts: TimescaleFacts): string[] {
  const upTo = facts.energyViewColumns.includes("avg_battery_power_kw")
    ? "003"
    : facts.energyViewColumns.length > 0
      ? "002"
      : facts.hasTelemetry
        ? "001"
        : "000";
  return files.filter((f) => f.slice(0, 3) <= upTo);
}

function readFiles(dir: string): MigrationFile[] {
  return readdirSync(dir)
    .filter((f) => f.endsWith(".sql"))
    .sort()
    .map((file) => {
      const body = readFileSync(path.join(dir, file), "utf8");
      return { file, body, checksum: checksum(body) };
    });
}

export async function setupTimescaleSchema(
  c: Client,
  opts: { dir: string; dryRun?: boolean; log?: (m: string) => void },
): Promise<string[]> {
  const log = opts.log ?? console.log;
  await c.query("select pg_advisory_lock(hashtext('volttrade-schema'))");
  try {
    const files = readFiles(opts.dir);
    const ledger = await c.query("select to_regclass('public.schema_migrations') as t");
    let applied = new Map<string, string>();
    if (ledger.rows[0]?.t) {
      const { rows } = await c.query("select filename, checksum from schema_migrations");
      applied = new Map(rows.map((r) => [r.filename as string, r.checksum as string]));
    } else {
      const tel = await c.query("select to_regclass('public.telemetry') as t");
      const view = await c.query(
        "select column_name as c from information_schema.columns where table_schema = 'public' and table_name = 'telemetry_hourly_energy'",
      );
      const had = baseline(
        files.map((f) => f.file),
        { hasTelemetry: Boolean(tel.rows[0]?.t), energyViewColumns: view.rows.map((r) => r.c as string) },
      );
      if (had.length > 0) log(`existing telemetry store, already has: ${had.join(", ")}`);
      applied = new Map(files.filter((f) => had.includes(f.file)).map((f) => [f.file, f.checksum]));
      if (!opts.dryRun) {
        await c.query(
          "create table if not exists schema_migrations (filename text primary key, checksum text not null, applied_at timestamptz not null default now())",
        );
        for (const [f, sum] of applied) {
          await c.query("insert into schema_migrations (filename, checksum) values ($1, $2) on conflict do nothing", [f, sum]);
        }
      }
    }
    const todo = pendingMigrations(files, applied);
    if (opts.dryRun) {
      for (const f of todo) log(`pending: ${f.file}`);
      return [];
    }
    for (const f of todo) {
      log(`applying ${f.file}`);
      for (const s of splitPostgres(f.body)) {
        try {
          await c.query(s);
        } catch (e) {
          throw new Error(`${f.file}: ${e instanceof Error ? e.message : e}\n  in: ${s.slice(0, 200)}`);
        }
      }
      await c.query("insert into schema_migrations (filename, checksum) values ($1, $2)", [f.file, f.checksum]);
    }
    return todo.map((f) => f.file);
  } finally {
    await c.query("select pg_advisory_unlock(hashtext('volttrade-schema'))").catch(() => undefined);
  }
}
