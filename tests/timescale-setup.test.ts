// Applying db/timescale/*.sql to telemetry stores in the states they are found
// in. Runs only with TIMESCALE_TEST_URL.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import pg from "pg";
import { splitPostgres } from "../api/setup/statements";
import { setupTimescaleSchema } from "../api/setup/timescale-schema";

const URL_ = process.env.TIMESCALE_TEST_URL;
const DIR = "db/timescale";
const FILES = readdirSync(DIR).filter((f) => f.endsWith(".sql")).sort();
const quiet = { dir: DIR, log: () => undefined };

describe.skipIf(!URL_)("setting up a real TimescaleDB", () => {
  let root: pg.Client;
  const open: pg.Client[] = [];
  const made: string[] = [];

  async function database(tag: string): Promise<pg.Client> {
    const name = `setup_${tag}_${process.pid}`;
    await root.query(`drop database if exists ${name}`);
    await root.query(`create database ${name}`);
    made.push(name);
    const u = new URL(URL_!);
    u.pathname = `/${name}`;
    const c = new pg.Client({ connectionString: u.toString() });
    await c.connect();
    await c.query("create extension if not exists timescaledb");
    open.push(c);
    return c;
  }
  const byHand = async (c: pg.Client, files: string[]) => {
    for (const f of files) for (const s of splitPostgres(readFileSync(`${DIR}/${f}`, "utf8"))) await c.query(s);
  };
  const n = async (c: pg.Client, sql: string) => Number((await c.query(sql)).rows[0].n);
  const sample = (c: pg.Client, hoursAgo: number) =>
    c.query(
      `insert into telemetry (ts, meter_id, active_power_kw, energy_import_kwh, values_json)
       select date_trunc('hour', now()) - make_interval(hours => $1) + g * interval '10 minutes', 1, 2, g, '{"batteryPowerKw": 3}'
       from generate_series(0, 5) g`,
      [hoursAgo],
    );

  beforeAll(async () => {
    root = new pg.Client({ connectionString: URL_! });
    await root.connect();
  });
  afterAll(async () => {
    for (const c of open) await c.end();
    for (const name of made) await root.query(`drop database if exists ${name} with (force)`);
    await root.end();
  });

  it("builds an empty store, and a second run changes nothing", async () => {
    const c = await database("empty");
    expect(await setupTimescaleSchema(c, quiet)).toEqual(FILES);
    expect(await n(c, "select count(*) as n from telemetry_hourly_energy")).toBe(0);
    expect(await setupTimescaleSchema(c, quiet)).toEqual([]);
  }, 60_000);

  it("brings a store that only ever got 001 up to date, keeping its history", async () => {
    // What docker-compose.prod.yml produced: 001 mounted, 002 and 003 not.
    const c = await database("only001");
    await byHand(c, FILES.slice(0, 1));
    await sample(c, 5);
    expect(await setupTimescaleSchema(c, quiet)).toEqual(FILES.slice(1));
    expect(await n(c, "select count(*) as n from telemetry")).toBe(6);
    await c.query("call refresh_continuous_aggregate('telemetry_hourly', null, null)");
    expect(await n(c, "select count(*) as n from telemetry_hourly_energy where meter_id = 1")).toBeGreaterThan(0);
  }, 60_000);

  it("leaves hours alone whose raw rows are already gone", async () => {
    // 002 and 003 begin by dropping the hourly aggregate. On a store that has
    // them, running them again would lose every hour past the raw retention.
    const c = await database("full");
    await byHand(c, FILES.slice(0, 3));
    await sample(c, 30);
    await c.query("call refresh_continuous_aggregate('telemetry_hourly', null, null)");
    const before = await n(c, "select count(*) as n from telemetry_hourly_energy");
    await c.query("select drop_chunks('telemetry', newer_than => now() - interval '100 days')");
    expect(await n(c, "select count(*) as n from telemetry")).toBe(0);
    expect(await setupTimescaleSchema(c, quiet)).toEqual(FILES.slice(3));
    expect(await n(c, "select count(*) as n from telemetry_hourly_energy")).toBe(before);
    expect(before).toBeGreaterThan(0);
    // They are what reports are made from now.
    const { rows } = await c.query("select meter_id, start_at, counters, stats, minutes, samples from telemetry_summaries");
    expect(rows).toHaveLength(before);
    expect(rows[0]).toMatchObject({
      meter_id: "1", minutes: 60, samples: 6,
      counters: { energyImportKwh: [[0, 0], [3599, 5]] },
      stats: { activePowerKw: [2, null, 2], batteryPowerKw: [3, null, null] },
    });
    expect(Date.now() - rows[0].start_at.getTime()).toBeGreaterThan(29 * 3_600_000);
  }, 60_000);
});
