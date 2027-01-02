// Measurements in TimescaleDB: for 300 to 500 gateways and more.
//
// Samples are in the hypertable `telemetry`, compressed after 7 days; quarters
// of an hour in `telemetry_summaries`, compressed after 60 (db/timescale).
//
// Used with TELEMETRY_STORE=timescale and TIMESCALE_URL=postgres://…
import { Pool, types as pgTypes, type PoolClient } from "pg";
import { isEnergyCounter } from "@contracts/devices";
import { asBucket, asNewest, asStored, asSummary, lateQuarters, updated, withValues } from "./arrived";
import type { Sample, Summary } from "./summary";
import {
  assertValidMetricKeys,
  COLUMN_BACKED_METRICS,
  type Average,
  type Bucket,
  type Expired,
  type LateNote,
  type MetricOf,
  type Newest,
  type Progress,
  type Reading,
  type StateChange,
  type TelemetryRow,
  type TelemetryStore,
  type Wanted,
} from "./types";

const METRIC_COLUMNS = Object.entries(COLUMN_BACKED_METRICS);
const COLUMNS = ["ts", "meter_id", ...METRIC_COLUMNS.map(([, column]) => column), "raw", "values_json"];
/** One statement takes 65,535 parameters. */
const ROWS_AT_ONCE = Math.floor(65_000 / COLUMNS.length);

// pg hands bigint columns back as STRINGS, because a bigint may not fit a
// JavaScript number. `meter_id` is one, and the callers look rows up by the
// numeric id MySQL gave them: `byMeter.get(7)` finds nothing under "7", and
// `row.meterId === meter.id` is never true. Ids and counts are far below 2^53,
// so they are parsed as numbers here, once, instead of at every call site.
const INT8_OID = 20;
export function parseInt8(value: string): number {
  const n = Number(value);
  if (!Number.isSafeInteger(n)) throw new Error(`bigint ${value} does not fit a number`);
  return n;
}
const poolTypes = {
  getTypeParser: ((oid: number, format?: "text" | "binary") =>
    oid === INT8_OID && format !== "binary"
      ? parseInt8
      : pgTypes.getTypeParser(oid, format as "text")) as typeof pgTypes.getTypeParser,
};

/** The column that holds a metric, or its place in the map of all. */
const metric = (key: string) => COLUMN_BACKED_METRICS[key] ?? `(values_json->>'${key}')::double precision`;

/** A stored row under the names that everything else in an export has. */
const asExported = (row: Record<string, unknown>): Record<string, unknown> =>
  Object.fromEntries(Object.entries(row).map(([k, v]) => [k.replace(/_(\w)/g, (_, c: string) => c.toUpperCase()), v]));

async function putNewest(client: PoolClient, rows: TelemetryRow[]): Promise<StateChange[]> {
  const stored = await client.query<{ meter_id: number; readings: unknown; rejected: unknown }>(
    "select meter_id, readings, rejected from device_values where meter_id = any($1::bigint[]) order by meter_id for update",
    [[...new Set(rows.map((r) => r.meterId))]],
  );
  const { newest, changes } = updated(new Map(stored.rows.map((r) => [r.meter_id, asStored(r)])), rows);
  if (newest.length === 0) return changes;
  await client.query(
    `insert into device_values (meter_id, readings, rejected)
       select * from unnest($1::bigint[], $2::jsonb[], $3::jsonb[])
     on conflict (meter_id) do update set readings = excluded.readings, rejected = excluded.rejected, updated_at = now()`,
    [newest.map((n) => n.meterId), newest.map((n) => JSON.stringify(n.readings)), newest.map((n) => JSON.stringify(n.rejected))],
  );
  return changes;
}

export class TimescaleTelemetryStore implements TelemetryStore {
  private pool: Pool;

  constructor(url: string) {
    this.pool = new Pool({ connectionString: url, max: 10, types: poolTypes });
    // A dropped idle connection is reported on the pool. Without a listener
    // that is an unhandled 'error' event, which ends the process.
    this.pool.on("error", (e) => console.warn("[telemetry] idle Timescale connection lost:", e.message));
  }

  private async inTransaction<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    // One that is lost in the middle says so on the client, not on the pool.
    const lost = () => undefined;
    client.on("error", lost);
    let broken = false;
    try {
      await client.query("begin");
      const done = await work(client);
      await client.query("commit");
      return done;
    } catch (e) {
      broken = await client.query("rollback").then(() => false, () => true);
      throw e;
    } finally {
      client.off("error", lost);
      client.release(broken);
    }
  }

  async writeBatch(rows: TelemetryRow[]): Promise<StateChange[]> {
    if (rows.length === 0) return [];
    const samples = withValues(rows);
    return this.inTransaction(async (client) => {
      for (let i = 0; i < samples.length; i += ROWS_AT_ONCE) {
        const params: unknown[] = [];
        const tuples = samples.slice(i, i + ROWS_AT_ONCE).map((r) => {
          params.push(
            r.ts,
            r.meterId,
            ...METRIC_COLUMNS.map(([key]) => r.values[key] ?? null),
            r.raw === undefined ? null : JSON.stringify(r.raw),
            JSON.stringify(r.values),
          );
          return `(${COLUMNS.map((_, j) => `$${params.length - COLUMNS.length + j + 1}`).join(",")})`;
        });
        await client.query(`insert into telemetry (${COLUMNS.join(",")}) values ${tuples.join(",")}`, params);
      }
      const changes = await putNewest(client, rows);
      // By the clock as it is now: the insert may have taken its time.
      const late = lateQuarters(rows);
      if (late.length > 0) {
        await client.query(
          `insert into telemetry_late (meter_id, start_at)
             select * from unnest($1::bigint[], $2::timestamptz[])
           on conflict (meter_id, start_at) do update set times = telemetry_late.times + 1`,
          [late.map((q) => q.meterId), late.map((q) => new Date(q.start))],
        );
      }
      return changes;
    });
  }

  async newest(meterIds: number[]): Promise<Map<number, Newest>> {
    if (meterIds.length === 0) return new Map();
    const { rows } = await this.pool.query<{ meter_id: number; readings: unknown; rejected: unknown }>(
      "select meter_id, readings, rejected from device_values where meter_id = any($1::bigint[])",
      [meterIds],
    );
    return new Map(rows.map((r) => [r.meter_id, asNewest(r)]));
  }

  async noteNewest(rows: TelemetryRow[]): Promise<void> {
    if (rows.length > 0) await this.inTransaction((client) => putNewest(client, rows));
  }

  async forgetNewest(meterIds: number[]): Promise<void> {
    if (meterIds.length > 0) await this.pool.query("delete from device_values where meter_id = any($1::bigint[])", [meterIds]);
  }

  async samples(meterIds: number[], from: number, to: number): Promise<Sample[]> {
    if (meterIds.length === 0) return [];
    const { rows } = await this.pool.query<{ meter_id: number; ts: Date; readings: Record<string, number> }>(
      `select meter_id, ts, coalesce(values_json, jsonb_build_object(${METRIC_COLUMNS.map(([key, column]) => `'${key}', ${column}`).join(", ")})) as readings
         from telemetry
        where meter_id = any($1::bigint[]) and ts >= $2 and ts < $3
        order by meter_id, ts`,
      [meterIds, new Date(from), new Date(to)],
    );
    return rows.map((r) => ({ meterId: r.meter_id, at: r.ts.getTime(), values: r.readings }));
  }

  async nearest(wanted: MetricOf[], side: "before" | "from", at: number, withinMs: number): Promise<Array<MetricOf & Reading>> {
    if (wanted.length === 0) return [];
    const [from, to, order] = side === "before" ? [at - withinMs, at, "desc"] : [at, at + withinMs, "asc"];
    const { rows } = await this.pool.query<{ id: number; key: string; ts: Date; value: number }>(
      `select w.id, w.key, t.ts, t.value from unnest($1::bigint[], $2::text[]) as w(id, key)
        cross join lateral (
          select ts, (values_json->>w.key)::float8 as value from telemetry
           where meter_id = w.id and ts >= $3 and ts < $4 and values_json->>w.key is not null
           order by ts ${order} limit 1) t`,
      [wanted.map((w) => w.meterId), wanted.map((w) => w.key), new Date(from), new Date(to)],
    );
    return rows.map((r) => ({ meterId: r.id, key: r.key, at: r.ts.getTime(), value: r.value }));
  }

  async buckets(meterId: number, keys: string[], from: number, to: number, bucketSec: number): Promise<Bucket[]> {
    assertValidMetricKeys(keys);
    if (!Number.isInteger(bucketSec) || bucketSec <= 0) throw new Error("bucketSec must be a positive integer");
    if (keys.length === 0) return [];
    const columns = keys.flatMap((key, i) => [isEnergyCounter(key) ? "max" : "avg", "min", "max"].map((f, j) => `${f}(${metric(key)}) as v${i}_${j}`));
    const { rows } = await this.pool.query(
      `select floor(extract(epoch from ts) / ${bucketSec})::float8 as b, count(*) as samples, ${columns.join(", ")}
         from telemetry
        where meter_id = $1 and ts >= $2 and ts < $3
        group by b
        order by b`,
      [meterId, new Date(from), new Date(to)],
    );
    return rows.map((r) => asBucket(r, keys, bucketSec));
  }

  async averages(meterIds: number[], key: string, from: number, to: number, bucketSec: number): Promise<Average[]> {
    assertValidMetricKeys([key]);
    const { rows } = await this.pool.query<{ device: string; b: number; value: number | null }>(
      `select meter_id as device, floor(extract(epoch from ts) / $4::float8) as b, avg(${metric(key)}) as value
         from telemetry
        where meter_id = any($1::bigint[]) and ts >= $2 and ts < $3
        group by meter_id, b`,
      [meterIds, new Date(from), new Date(to), bucketSec],
    );
    return rows.flatMap((r) => (r.value === null ? [] : [{ meterId: Number(r.device), start: r.b * bucketSec * 1000, value: r.value }]));
  }

  async lastChangeSince(meterId: number, key: string, value: number, since: Date): Promise<Date | null> {
    assertValidMetricKeys([key]);
    const { rows } = await this.pool.query<{ ts: Date }>(
      `select ts from telemetry
        where meter_id = $1 and ts >= $2 and ${metric(key)} is not null and ${metric(key)} <> $3
        order by ts desc
        limit 1`,
      [meterId, since, value],
    );
    return rows[0]?.ts ?? null;
  }

  async oldestSample(meterIds: number[]): Promise<Map<number, number>> {
    // One at a time: an aggregate over all of them would read every chunk.
    const { rows } = await this.pool.query<{ id: number; ts: Date }>(
      `select m.id, t.ts from unnest($1::bigint[]) as m(id)
        cross join lateral (select ts from telemetry where meter_id = m.id order by ts limit 1) t`,
      [meterIds],
    );
    return new Map(rows.map((r) => [r.id, r.ts.getTime()]));
  }

  async sampleCount(meterIds: number[], since: Date): Promise<number> {
    const { rows } = await this.pool.query<{ n: number }>("select count(*) as n from telemetry where meter_id = any($1::bigint[]) and ts >= $2", [
      meterIds,
      since,
    ]);
    return rows[0].n;
  }

  async summaries(meterIds: number[], from: number, to: number, want: Wanted): Promise<Summary[]> {
    if (meterIds.length === 0) return [];
    const stats = want.stats ?? [];
    assertValidMetricKeys(stats);
    const columns = [want.counters ? "counters" : "null as counters", ...stats.map((key, i) => `stats->'${key}' as s${i}`)];
    const { rows } = await this.pool.query(
      `select meter_id as "meterId", extract(epoch from start_at)::float8 as "startSec", minutes, samples, ${columns.join(", ")}
         from telemetry_summaries
        where meter_id = any($1::bigint[]) and start_at >= $2 and start_at < $3
        order by meter_id, start_at`,
      [meterIds, new Date(from), new Date(to)],
    );
    return rows.map((r) => asSummary(r, stats));
  }

  async sums(meterIds: number[], key: string, from: number, to: number): Promise<Map<number, number>> {
    assertValidMetricKeys([key]);
    const { rows } = await this.pool.query<{ start_at: Date; total: number | null }>(
      `select start_at, sum((stats->'${key}'->>0)::float8) as total
         from telemetry_summaries
        where meter_id = any($1::bigint[]) and start_at >= $2 and start_at < $3 and minutes = 15
        group by start_at`,
      [meterIds, new Date(from), new Date(to)],
    );
    return new Map(rows.flatMap((r) => (r.total === null ? [] : [[r.start_at.getTime(), r.total]])));
  }

  async neighbours(meterIds: number[], from: number, to: number): Promise<Summary[]> {
    if (meterIds.length === 0) return [];
    const columns = `meter_id as "meterId", extract(epoch from start_at)::float8 as "startSec", minutes, samples, counters`;
    const { rows } = await this.pool.query(
      `select t.* from unnest($1::bigint[]) as m(id) cross join lateral (
          (select ${columns} from telemetry_summaries where meter_id = m.id and start_at < $2 and counters <> '{}' order by start_at desc limit 1)
          union all
          (select ${columns} from telemetry_summaries where meter_id = m.id and start_at >= $3 and counters <> '{}' order by start_at limit 1)
        ) t`,
      [meterIds, new Date(from), new Date(to)],
    );
    return rows.map((r) => asSummary(r, []));
  }

  async saveSummaries(rows: Summary[], insteadOf: Array<{ meterId: number; start: number }> = []): Promise<void> {
    if (rows.length === 0 && insteadOf.length === 0) return;
    await this.inTransaction(async (client) => {
      if (insteadOf.length > 0) {
        await client.query(
          `delete from telemetry_summaries
            where minutes = 60 and (meter_id, start_at) in (select * from unnest($1::bigint[], $2::timestamptz[]))`,
          [insteadOf.map((h) => h.meterId), insteadOf.map((h) => new Date(h.start))],
        );
      }
      for (let i = 0; i < rows.length; i += 2_000) {
        const part = rows.slice(i, i + 2_000);
        await client.query(
          `insert into telemetry_summaries (meter_id, start_at, minutes, samples, counters, stats)
             select * from unnest($1::bigint[], $2::timestamptz[], $3::smallint[], $4::int[], $5::jsonb[], $6::jsonb[])
           on conflict (meter_id, start_at) do update
             set minutes = excluded.minutes, samples = excluded.samples, counters = excluded.counters, stats = excluded.stats
             where excluded.samples >= telemetry_summaries.samples`,
          [
            part.map((r) => r.meterId),
            part.map((r) => new Date(r.start)),
            part.map((r) => r.minutes),
            part.map((r) => r.samples),
            part.map((r) => JSON.stringify(r.counters)),
            part.map((r) => JSON.stringify(r.stats)),
          ],
        );
      }
    });
  }

  async progress(): Promise<Progress | null> {
    const { rows } = await this.pool.query<{ done_from: Date | null; done_to: Date }>("select done_from, done_to from telemetry_progress limit 1");
    return rows[0] ? { from: rows[0].done_from?.getTime() ?? null, to: rows[0].done_to.getTime() } : null;
  }

  async saveProgress({ from, to }: Progress): Promise<void> {
    await this.pool.query(
      `insert into telemetry_progress (id, done_from, done_to) values (1, $1, $2)
       on conflict (id) do update set done_from = excluded.done_from, done_to = excluded.done_to`,
      [from === null ? null : new Date(from), new Date(to)],
    );
  }

  async late(limit: number): Promise<LateNote[]> {
    const { rows } = await this.pool.query<{ meter_id: number; start_at: Date; times: number }>(
      "select meter_id, start_at, times from telemetry_late order by start_at, meter_id limit $1",
      [limit],
    );
    return rows.map((r) => ({ meterId: r.meter_id, start: r.start_at.getTime(), times: r.times }));
  }

  async settled(notes: LateNote[]): Promise<void> {
    await this.pool.query(
      `delete from telemetry_late
        where (meter_id, start_at, times) in (select * from unnest($1::bigint[], $2::timestamptz[], $3::int[]))`,
      [notes.map((n) => n.meterId), notes.map((n) => new Date(n.start)), notes.map((n) => n.times)],
    );
  }

  async purge({ groups, before }: Expired, forMs: number): Promise<{ deleted: number; finished: boolean }> {
    const until = Date.now() + forMs;
    // Whole chunks, a week each, that nobody keeps any more: they are gone at
    // once. Single samples are only deleted for those who keep less than others.
    const nobody = Math.min(before, ...groups.map((g) => g.before));
    const { rows } = await this.pool.query<{ n: number }>(
      `select count(*) as n from telemetry where ts < (
         select max(range_end) from timescaledb_information.chunks where hypertable_name = 'telemetry' and range_end <= $1)`,
      [new Date(nobody)],
    );
    await this.pool.query("select drop_chunks('telemetry', older_than => $1::timestamptz)", [new Date(nobody)]);
    let deleted = rows[0].n;
    const less = groups.filter((g) => g.before > nobody);
    if (before > nobody) {
      const { rowCount } = await this.pool.query("delete from telemetry where ts < $2 and meter_id <> all($1::bigint[])", [
        groups.flatMap((g) => g.meterIds),
        new Date(before),
      ]);
      deleted += rowCount ?? 0;
    }
    for (const g of less) {
      if (Date.now() > until) return { deleted, finished: false };
      const { rowCount } = await this.pool.query("delete from telemetry where ts < $2 and meter_id = any($1::bigint[])", [g.meterIds, new Date(g.before)]);
      deleted += rowCount ?? 0;
    }
    return { deleted, finished: true };
  }

  async deleteMeterData(meterIds: number[]): Promise<{ raw: number; rollups: number }> {
    if (meterIds.length === 0) return { raw: 0, rollups: 0 };
    // Counted first and not read off the DELETE: when whole compressed batches
    // are dropped, the number of rows it reports is nothing for a record.
    const { rows: before } = await this.pool.query<{ n: number }>("select count(*) as n from telemetry where meter_id = any($1::bigint[])", [meterIds]);
    await this.pool.query("delete from telemetry where meter_id = any($1::bigint[])", [meterIds]);
    let rollups = 0;
    for (const table of ["telemetry_summaries", ...(await this.oldAggregates())]) {
      const { rows } = await this.pool.query<{ n: number }>(`select count(*) as n from ${table} where meter_id = any($1::bigint[])`, [meterIds]);
      await this.pool.query(`delete from ${table} where meter_id = any($1::bigint[])`, [meterIds]);
      rollups += rows[0].n;
    }
    await this.pool.query("delete from telemetry_late where meter_id = any($1::bigint[])", [meterIds]);
    await this.forgetNewest(meterIds);
    return { raw: before[0].n, rollups };
  }

  /** Where the aggregates of the version before keep their rows. They are not
   *  refreshed to get rid of some: that would also wipe hours of every other
   *  device whose samples are gone already. */
  private async oldAggregates(): Promise<string[]> {
    const { rows } = await this.pool.query<{ name: string }>(
      `select format('%I.%I', materialization_hypertable_schema, materialization_hypertable_name) as name
         from timescaledb_information.continuous_aggregates where hypertable_name = 'telemetry'`,
    );
    return rows.map((r) => r.name);
  }

  async *exportRaw(meterIds: number[], from: Date, to: Date, pageSize = 5_000): AsyncGenerator<Record<string, unknown>[]> {
    if (meterIds.length === 0) return;
    // This table has no id, and the same sample may be in it twice: a page that
    // begins "after the last one" would skip one of two. The cursor reads the
    // table as it was when it was opened, in order.
    yield* this.pages(
      `select * from telemetry where meter_id = any($1::bigint[]) and ts >= $2 and ts <= $3 order by ts, meter_id`,
      [meterIds, from, to],
      pageSize,
    );
  }

  async *exportSummaries(meterIds: number[], from: Date, to: Date, pageSize = 5_000): AsyncGenerator<Record<string, unknown>[]> {
    if (meterIds.length === 0) return;
    yield* this.pages(
      `select * from telemetry_summaries where meter_id = any($1::bigint[]) and start_at >= $2 and start_at <= $3 order by meter_id, start_at`,
      [meterIds, from, to],
      pageSize,
    );
  }

  private async *pages(select: string, params: unknown[], pageSize: number): AsyncGenerator<Record<string, unknown>[]> {
    const client = await this.pool.connect();
    let finished = false;
    try {
      await client.query("begin read only");
      await client.query(`declare export_cur no scroll cursor for ${select}`, params);
      for (;;) {
        const { rows } = await client.query(`fetch forward ${Math.max(1, Math.floor(pageSize))} from export_cur`);
        if (rows.length === 0) break;
        yield rows.map(asExported);
      }
      await client.query("commit");
      finished = true;
    } finally {
      // Also reached when the caller stops early. A client that goes back to
      // the pool inside a transaction would run the next caller's queries in
      // it: it is rolled back first, and thrown away if even that fails.
      let broken = false;
      if (!finished) broken = await client.query("rollback").then(() => false, () => true);
      client.release(broken);
    }
  }

  async probe(): Promise<void> {
    const undo = new Error("only tried");
    await this.inTransaction(async (client) => {
      await client.query("insert into telemetry (ts, meter_id) values (now(), 0)");
      throw undo;
    }).catch((e) => {
      if (e !== undo) throw e;
    });
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}
