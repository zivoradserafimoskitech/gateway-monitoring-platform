// Measurements in the same MySQL database as everything else: for small fleets,
// up to about 50 gateways that report every minute. Above that, TimescaleDB.
import { and, asc, eq, gt, gte, inArray, lte, or, sql, type SQL } from "drizzle-orm";
import { getDb, createWriteDb, type Tx } from "../queries/connection";
import { thisSecond } from "../queries/time";
import { deviceValues, telemetry, telemetryLate, telemetryProgress, telemetrySummaries } from "@db/schema";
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

// What devices send has connections of its own: however busy the pages are, it
// does not wait for theirs.
let writeDb: ReturnType<typeof createWriteDb> | null = null;
const getWriteDb = () => (writeDb ??= createWriteDb({ connectionLimit: 4, enableKeepAlive: true }));

type Rows = Array<Record<string, unknown>>;
const query = async (q: SQL): Promise<Rows> => ((await getDb().execute(q)) as unknown as [Rows])[0];
const affected = async (q: SQL): Promise<number> => Number(((await getDb().execute(q)) as unknown as [{ affectedRows?: number }])[0].affectedRows ?? 0);

/** A moment, for comparing with a column: the sessions are in UTC. */
const utc = (ms: number) => new Date(ms).toISOString().slice(0, 19).replace("T", " ");
const list = (ids: number[]) => sql.join(ids.map((id) => sql`${id}`), sql`, `);
/** The devices and quarters or hours of `rows`, as pairs. */
const pairs = (rows: Array<{ meterId: number; start: number }>) => sql.join(rows.map((r) => sql`(${r.meterId}, ${utc(r.start)})`), sql`, `);
const jsonPath = (key: string) => `$."${key}"`;

/** The column that holds a metric, or its place in the map of all. */
const metric = (key: string): SQL => {
  const column = COLUMN_BACKED_METRICS[key];
  return column ? sql.raw(column) : sql`cast(json_unquote(json_extract(values_json, ${jsonPath(key)})) as double)`;
};

/** In parts: a statement with ten thousand rows locks and sends too much. */
async function inParts<T>(all: T[], size: number, work: (part: T[]) => Promise<unknown>): Promise<void> {
  for (let i = 0; i < all.length; i += size) await work(all.slice(i, i + size));
}

const DELETE_AT_ONCE = 5_000;

async function putNewest(tx: Tx, rows: TelemetryRow[]): Promise<StateChange[]> {
  const stored = await tx
    .select({ meterId: deviceValues.meterId, readings: deviceValues.readings, rejected: deviceValues.rejected })
    .from(deviceValues)
    .where(inArray(deviceValues.meterId, [...new Set(rows.map((r) => r.meterId))]))
    .orderBy(asc(deviceValues.meterId))
    .for("update");
  const { newest, changes } = updated(new Map(stored.map((r) => [r.meterId, asStored(r)])), rows);
  if (newest.length > 0) {
    await tx
      .insert(deviceValues)
      .values(newest)
      .onDuplicateKeyUpdate({ set: { readings: sql`values(readings)`, rejected: sql`values(rejected)` } });
  }
  return changes;
}

export class MySqlTelemetryStore implements TelemetryStore {
  async writeBatch(rows: TelemetryRow[]): Promise<StateChange[]> {
    if (rows.length === 0) return [];
    return getWriteDb().transaction(
      async (tx) => {
        const samples = withValues(rows).map(({ meterId, ts, values: v, raw }) => ({
          meterId,
          // The column rounds; the last half second would be in the next quarter.
          ts: thisSecond(ts.getTime()),
          voltageL1: v.voltageL1 ?? null,
          voltageL2: v.voltageL2 ?? null,
          voltageL3: v.voltageL3 ?? null,
          currentL1: v.currentL1 ?? null,
          currentL2: v.currentL2 ?? null,
          currentL3: v.currentL3 ?? null,
          activePowerKw: v.activePowerKw ?? null,
          reactivePowerKvar: v.reactivePowerKvar ?? null,
          apparentPowerKva: v.apparentPowerKva ?? null,
          powerFactor: v.powerFactor ?? null,
          frequencyHz: v.frequencyHz ?? null,
          energyImportKwh: v.energyImportKwh ?? null,
          energyExportKwh: v.energyExportKwh ?? null,
          demandKw: v.demandKw ?? null,
          valuesJson: v,
          raw: (raw ?? null) as Record<string, unknown> | null,
        }));
        if (samples.length > 0) await tx.insert(telemetry).values(samples);
        const changes = await putNewest(tx, rows);
        // By the clock as it is now: the insert may have taken its time.
        const late = lateQuarters(rows);
        if (late.length > 0) {
          await tx
            .insert(telemetryLate)
            .values(late.map((q) => ({ meterId: q.meterId, startAt: new Date(q.start) })))
            .onDuplicateKeyUpdate({ set: { times: sql`times + 1` } });
        }
        return changes;
      },
      { isolationLevel: "read committed" },
    );
  }

  async newest(meterIds: number[]): Promise<Map<number, Newest>> {
    if (meterIds.length === 0) return new Map();
    const rows = await getDb().select().from(deviceValues).where(inArray(deviceValues.meterId, meterIds));
    return new Map(rows.map((r) => [r.meterId, asNewest(r)]));
  }

  async noteNewest(rows: TelemetryRow[]): Promise<void> {
    if (rows.length > 0) await getWriteDb().transaction((tx) => putNewest(tx, rows), { isolationLevel: "read committed" });
  }

  async forgetNewest(meterIds: number[]): Promise<void> {
    if (meterIds.length > 0) await getDb().delete(deviceValues).where(inArray(deviceValues.meterId, meterIds));
  }

  async samples(meterIds: number[], from: number, to: number): Promise<Sample[]> {
    if (meterIds.length === 0) return [];
    const rows = await query(sql`
      select meter_id as meterId, unix_timestamp(ts) as sec, coalesce(values_json, json_object(${sql.join(
        Object.entries(COLUMN_BACKED_METRICS).map(([key, column]) => sql`${key}, ${sql.raw(column)}`),
        sql`, `,
      )})) as readings
      from telemetry
      where meter_id in (${list(meterIds)}) and ts >= ${utc(from)} and ts < ${utc(to)}
      order by meter_id, ts, id`);
    return rows.map((r) => ({
      meterId: Number(r.meterId),
      at: Number(r.sec) * 1000,
      values: (typeof r.readings === "string" ? JSON.parse(r.readings) : r.readings) as Record<string, number>,
    }));
  }

  async nearest(wanted: MetricOf[], side: "before" | "from", at: number, withinMs: number): Promise<Array<MetricOf & Reading>> {
    assertValidMetricKeys(wanted.map((w) => w.key));
    const [time, order] =
      side === "before" ? [sql`ts < ${utc(at)} and ts >= ${utc(at - withinMs)}`, sql`desc`] : [sql`ts >= ${utc(at)} and ts < ${utc(at + withinMs)}`, sql`asc`];
    const found: Array<MetricOf & Reading> = [];
    await inParts(wanted, 100, async (part) => {
      const ones = part.map(
        ({ meterId, key }) => sql`(
        select meter_id as meterId, ${key} as metric, unix_timestamp(ts) as sec, ${metric(key)} as value from telemetry
        where meter_id = ${meterId} and ${time} and ${metric(key)} is not null order by ts ${order}, id ${order} limit 1)`,
      );
      for (const r of await query(sql.join(ones, sql` union all `))) {
        found.push({ meterId: Number(r.meterId), key: String(r.metric), at: Number(r.sec) * 1000, value: Number(r.value) });
      }
    });
    return found;
  }

  async buckets(meterId: number, keys: string[], from: number, to: number, bucketSec: number): Promise<Bucket[]> {
    assertValidMetricKeys(keys);
    if (!Number.isInteger(bucketSec) || bucketSec <= 0) throw new Error("bucketSec must be a positive integer");
    if (keys.length === 0) return [];
    const columns = keys.flatMap((key, i) =>
      [isEnergyCounter(key) ? "max" : "avg", "min", "max"].map((f, j) => sql`${sql.raw(f)}(${metric(key)}) as ${sql.raw(`v${i}_${j}`)}`),
    );
    const rows = await query(sql`
      select floor(unix_timestamp(ts) / ${bucketSec}) as b, count(*) as samples, ${sql.join(columns, sql`, `)}
      from telemetry
      where meter_id = ${meterId} and ts >= ${utc(from)} and ts < ${utc(to)}
      group by b
      order by b`);
    return rows.map((r) => asBucket(r, keys, bucketSec));
  }

  async averages(meterIds: number[], key: string, from: number, to: number, bucketSec: number): Promise<Average[]> {
    assertValidMetricKeys([key]);
    if (meterIds.length === 0) return [];
    const rows = await query(sql`
      select meter_id as device, floor(unix_timestamp(ts) / ${bucketSec}) as b, avg(${metric(key)}) as value
      from telemetry
      where meter_id in (${list(meterIds)}) and ts >= ${utc(from)} and ts < ${utc(to)}
      group by device, b`);
    return rows.flatMap((r) => (r.value === null ? [] : [{ meterId: Number(r.device), start: Number(r.b) * bucketSec * 1000, value: Number(r.value) }]));
  }

  async lastChangeSince(meterId: number, key: string, value: number, since: Date): Promise<Date | null> {
    assertValidMetricKeys([key]);
    const rows = await query(sql`
      select unix_timestamp(ts) as sec from telemetry
      where meter_id = ${meterId} and ts >= ${utc(since.getTime())}
        and ${metric(key)} is not null and ${metric(key)} <> ${value}
      order by ts desc
      limit 1`);
    return rows[0] ? new Date(Number(rows[0].sec) * 1000) : null;
  }

  async oldestSample(meterIds: number[]): Promise<Map<number, number>> {
    if (meterIds.length === 0) return new Map();
    const rows = await query(sql`
      select meter_id as meterId, unix_timestamp(min(ts)) as sec from telemetry where meter_id in (${list(meterIds)}) group by meter_id`);
    return new Map(rows.map((r) => [Number(r.meterId), Number(r.sec) * 1000]));
  }

  async sampleCount(meterIds: number[], since: Date): Promise<number> {
    if (meterIds.length === 0) return 0;
    const rows = await query(sql`select count(*) as n from telemetry where meter_id in (${list(meterIds)}) and ts >= ${utc(since.getTime())}`);
    return Number(rows[0].n);
  }

  async summaries(meterIds: number[], from: number, to: number, want: Wanted): Promise<Summary[]> {
    if (meterIds.length === 0) return [];
    const stats = want.stats ?? [];
    assertValidMetricKeys(stats);
    const columns = [
      want.counters ? sql`counters` : sql`null as counters`,
      ...stats.map((key, i) => sql`json_extract(stats, ${jsonPath(key)}) as ${sql.raw(`s${i}`)}`),
    ];
    const rows = await query(sql`
      select meter_id as meterId, unix_timestamp(start_at) as startSec, minutes, samples, ${sql.join(columns, sql`, `)}
      from telemetry_summaries
      where meter_id in (${list(meterIds)}) and start_at >= ${utc(from)} and start_at < ${utc(to)}
      order by meter_id, start_at`);
    return rows.map((r) => asSummary(r, stats));
  }

  async sums(meterIds: number[], key: string, from: number, to: number): Promise<Map<number, number>> {
    assertValidMetricKeys([key]);
    const rows = await query(sql`
      select unix_timestamp(start_at) as sec, sum(json_extract(stats, ${`${jsonPath(key)}[0]`})) as total
      from telemetry_summaries
      where meter_id in (${list(meterIds)}) and start_at >= ${utc(from)} and start_at < ${utc(to)} and minutes = 15
      group by start_at`);
    return new Map(rows.flatMap((r) => (r.total === null ? [] : [[Number(r.sec) * 1000, Number(r.total)]])));
  }

  async neighbours(meterIds: number[], from: number, to: number): Promise<Summary[]> {
    const found: Summary[] = [];
    await inParts(meterIds, 100, async (ids) => {
      const one = (id: number, where: SQL, order: SQL) => sql`(
        select meter_id as meterId, unix_timestamp(start_at) as startSec, minutes, samples, counters from telemetry_summaries
        where meter_id = ${id} and ${where} and json_length(counters) > 0 order by start_at ${order} limit 1)`;
      const parts = ids.flatMap((id) => [one(id, sql`start_at < ${utc(from)}`, sql`desc`), one(id, sql`start_at >= ${utc(to)}`, sql`asc`)]);
      for (const r of await query(sql.join(parts, sql` union all `))) found.push(asSummary(r, []));
    });
    return found;
  }

  async saveSummaries(rows: Summary[], insteadOf: Array<{ meterId: number; start: number }> = []): Promise<void> {
    await getDb().transaction(async (tx) => {
      await inParts(insteadOf, 500, (part) =>
        tx.execute(sql`delete from telemetry_summaries where minutes = 60 and (meter_id, start_at) in (${pairs(part)})`),
      );
      await inParts(rows, 500, (part) =>
        tx
          .insert(telemetrySummaries)
          .values(part.map(({ start, ...r }) => ({ ...r, startAt: new Date(start) })))
          // `samples` last: what is compared must not have been changed yet.
          .onDuplicateKeyUpdate({
            set: {
              counters: sql`if(values(samples) >= samples, values(counters), counters)`,
              stats: sql`if(values(samples) >= samples, values(stats), stats)`,
              minutes: sql`if(values(samples) >= samples, values(minutes), minutes)`,
              samples: sql`greatest(values(samples), samples)`,
            },
          }),
      );
    });
  }

  async progress(): Promise<Progress | null> {
    const [row] = await getDb().select().from(telemetryProgress).limit(1);
    return row ? { from: row.doneFrom?.getTime() ?? null, to: row.doneTo.getTime() } : null;
  }

  async saveProgress({ from, to }: Progress): Promise<void> {
    const row = { doneFrom: from === null ? null : new Date(from), doneTo: new Date(to) };
    await getDb().insert(telemetryProgress).values({ id: 1, ...row }).onDuplicateKeyUpdate({ set: row });
  }

  async late(limit: number): Promise<LateNote[]> {
    const rows = await getDb().select().from(telemetryLate).orderBy(asc(telemetryLate.startAt), asc(telemetryLate.meterId)).limit(limit);
    return rows.map((r) => ({ meterId: r.meterId, start: r.startAt.getTime(), times: r.times }));
  }

  async settled(notes: LateNote[]): Promise<void> {
    await inParts(notes, 500, (part) =>
      getDb().execute(sql`delete from telemetry_late where (meter_id, start_at, times) in (${sql.join(
        part.map((n) => sql`(${n.meterId}, ${utc(n.start)}, ${n.times})`),
        sql`, `,
      )})`),
    );
  }

  async purge({ groups, before }: Expired, forMs: number): Promise<{ deleted: number; finished: boolean }> {
    const until = Date.now() + forMs;
    let deleted = 0;
    // By device, because only that is indexed; those that are not in the list
    // of devices any more have samples here too.
    const own = new Map(groups.flatMap((g) => g.meterIds.map((id) => [id, g.before])));
    const all = await query(sql`select meter_id as meterId, unix_timestamp(min(ts)) as sec from telemetry group by meter_id`);
    for (const r of all) {
      const id = Number(r.meterId);
      const cutoff = own.get(id) ?? before;
      if (Number(r.sec) * 1000 >= cutoff) continue;
      for (;;) {
        const n = await affected(sql`delete from telemetry where meter_id = ${id} and ts < ${utc(cutoff)} limit ${sql.raw(String(DELETE_AT_ONCE))}`);
        deleted += n;
        if (n < DELETE_AT_ONCE) break;
        if (Date.now() > until) return { deleted, finished: false };
      }
      if (Date.now() > until) return { deleted, finished: false };
    }
    return { deleted, finished: true };
  }

  async deleteMeterData(meterIds: number[]): Promise<{ raw: number; rollups: number }> {
    let raw = 0;
    let rollups = 0;
    await inParts(meterIds, 500, async (ids) => {
      raw += await affected(sql`delete from telemetry where meter_id in (${list(ids)})`);
      rollups += await affected(sql`delete from telemetry_summaries where meter_id in (${list(ids)})`);
      rollups += await affected(sql`delete from telemetry_hourly where meter_id in (${list(ids)})`);
      await affected(sql`delete from telemetry_late where meter_id in (${list(ids)})`);
      await this.forgetNewest(ids);
    });
    return { raw, rollups };
  }

  async *exportRaw(meterIds: number[], from: Date, to: Date, pageSize = 5_000): AsyncGenerator<Record<string, unknown>[]> {
    if (meterIds.length === 0) return;
    // By (ts, id) and not by number of rows: the table is written to while this
    // runs, and pages by number would then skip or repeat some.
    for (let after = { ts: from, id: 0 }; ; ) {
      const page = await getDb()
        .select()
        .from(telemetry)
        .where(
          and(
            inArray(telemetry.meterId, meterIds),
            gte(telemetry.ts, after.ts),
            lte(telemetry.ts, to),
            or(gt(telemetry.ts, after.ts), gt(telemetry.id, after.id)),
          ),
        )
        .orderBy(asc(telemetry.ts), asc(telemetry.id))
        .limit(pageSize);
      if (page.length > 0) yield page;
      if (page.length < pageSize) return;
      after = page.at(-1)!;
    }
  }

  async *exportSummaries(meterIds: number[], from: Date, to: Date, pageSize = 5_000): AsyncGenerator<Record<string, unknown>[]> {
    for (const meterId of meterIds) {
      for (let after = new Date(from.getTime() - 1000); ; ) {
        const page = await getDb()
          .select()
          .from(telemetrySummaries)
          .where(and(eq(telemetrySummaries.meterId, meterId), gt(telemetrySummaries.startAt, after), lte(telemetrySummaries.startAt, to)))
          .orderBy(asc(telemetrySummaries.startAt))
          .limit(pageSize);
        if (page.length > 0) yield page;
        if (page.length < pageSize) break;
        after = page.at(-1)!.startAt;
      }
    }
  }

  async probe(): Promise<void> {
    const undo = new Error("only tried");
    await getWriteDb()
      .transaction(async (tx) => {
        await tx.insert(telemetry).values({ meterId: 0, ts: thisSecond() });
        throw undo;
      })
      .catch((e) => {
        if (e !== undo) throw e;
      });
  }

  async close(): Promise<void> {
    // The connections belong to api/queries/connection.
  }
}
