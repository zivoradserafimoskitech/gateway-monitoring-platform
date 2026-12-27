// TimescaleDB telemetry store — production path for 300–500+ gateways.
//
// Telemetry lives in a `telemetry` hypertable (see db/timescale/001_init.sql):
//   - automatic time partitioning + (meter_id, ts) index
//   - native compression after 7 days (~10x)
//   - retention policy: raw data dropped after 90 days
//   - continuous aggregates: `telemetry_hourly` (+ the telemetry_hourly_energy
//     view over it, db/timescale/002) carries the first/last/min/max counters
//     that daily reports past the 90-day raw cutoff are rebuilt from;
//     `telemetry_daily` stays available for ad-hoc/BI queries
//
// Activated by setting: TELEMETRY_STORE=timescale + TIMESCALE_URL=postgres://...
import { Pool, types as pgTypes } from "pg";
import type {
  DailyReportOpts,
  DailyReportRow,
  EnergyIntervalBucket,
  HistoryPoint,
  MetricSeriesBucket,
  Readings,
  TelemetryRow,
  TelemetryStore,
  TrendPoint,
} from "./types";
import { COLUMN_BACKED_METRICS, assertValidMetricKeys } from "./types";
import { env } from "../lib/env";
import { aggregateUpperBound, retentionCutoff } from "./retention";
import { CLOCK_SKEW_MS, mergeDayRows, mergeEnergyBuckets, mergeHistoryPoints, newestReadings } from "./merge";

const COLS = [
  "ts",
  "meter_id",
  "voltage_l1",
  "voltage_l2",
  "voltage_l3",
  "current_l1",
  "current_l2",
  "current_l3",
  "active_power_kw",
  "reactive_power_kvar",
  "apparent_power_kva",
  "power_factor",
  "frequency_hz",
  "energy_import_kwh",
  "energy_export_kwh",
  "demand_kw",
  "raw",
  // v5 finding #5: the Timescale store used to DROP the open values map —
  // switching stores silently lost every inverter/BESS/weather register.
  "values_json",
] as const;

// pg hands bigint columns back as STRINGS, because a bigint may not fit a
// JavaScript number. `meter_id` is one, and the callers look rows up by the
// numeric id MySQL gave them: `byMeter.get(7)` finds nothing under "7", and
// `row.meterId === meter.id` is never true. Everything keyed by meter — site
// totals, report rows, EMS lookups — came back empty with this store and
// worked with the MySQL one. Ids and counts are far below 2^53, so they are
// parsed as numbers here, once, instead of at every call site.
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

/** A stored row under the names that everything else in an export has. */
const asExported = ({ meter_id, ...row }: Record<string, unknown>): Record<string, unknown> => ({
  meterId: Number(meter_id),
  ...Object.fromEntries(Object.entries(row).map(([k, v]) => [k.replace(/_(\w)/g, (_, c: string) => c.toUpperCase()), v])),
});

export class TimescaleTelemetryStore implements TelemetryStore {
  private pool: Pool;

  constructor(url: string) {
    this.pool = new Pool({ connectionString: url, max: 10, types: poolTypes });
    // A dropped idle connection is reported on the pool. Without a listener
    // that is an unhandled 'error' event, which ends the process.
    this.pool.on("error", (e) => console.warn("[telemetry] idle Timescale connection lost:", e.message));
  }

  async writeBatch(rows: TelemetryRow[]): Promise<void> {
    if (rows.length === 0) return;
    const values: unknown[] = [];
    const tuples = rows.map((r, i) => {
      const base = i * COLS.length;
      values.push(
        r.ts,
        r.meterId,
        r.values.voltageL1 ?? null,
        r.values.voltageL2 ?? null,
        r.values.voltageL3 ?? null,
        r.values.currentL1 ?? null,
        r.values.currentL2 ?? null,
        r.values.currentL3 ?? null,
        r.values.activePowerKw ?? null,
        r.values.reactivePowerKvar ?? null,
        r.values.apparentPowerKva ?? null,
        r.values.powerFactor ?? null,
        r.values.frequencyHz ?? null,
        r.values.energyImportKwh ?? null,
        r.values.energyExportKwh ?? null,
        r.values.demandKw ?? null,
        r.raw === undefined ? null : JSON.stringify(r.raw),
        JSON.stringify(r.values),
      );
      return `(${COLS.map((_, j) => `$${base + j + 1}`).join(",")})`;
    });
    await this.pool.query(
      `insert into telemetry (${COLS.join(",")}) values ${tuples.join(",")}`,
      values,
    );
  }

  async latest(meterId: number): Promise<TelemetryRow | null> {
    const { rows } = await this.pool.query(
      `select * from telemetry where meter_id = $1 order by ts desc limit 1`,
      [meterId],
    );
    const r = rows[0];
    if (!r) return null;
    // Same merge rule as the MySQL store: fixed columns first, values_json
    // (open key map) wins on conflicts so corrected decodes propagate.
    const json = (r.values_json ?? {}) as Record<string, number>;
    return {
      meterId: r.meter_id,
      ts: r.ts,
      values: {
        voltageL1: r.voltage_l1 ?? undefined,
        voltageL2: r.voltage_l2 ?? undefined,
        voltageL3: r.voltage_l3 ?? undefined,
        currentL1: r.current_l1 ?? undefined,
        currentL2: r.current_l2 ?? undefined,
        currentL3: r.current_l3 ?? undefined,
        activePowerKw: r.active_power_kw ?? undefined,
        reactivePowerKvar: r.reactive_power_kvar ?? undefined,
        apparentPowerKva: r.apparent_power_kva ?? undefined,
        powerFactor: r.power_factor ?? undefined,
        frequencyHz: r.frequency_hz ?? undefined,
        energyImportKwh: r.energy_import_kwh ?? undefined,
        energyExportKwh: r.energy_export_kwh ?? undefined,
        demandKw: r.demand_kw ?? undefined,
        ...json,
      },
    };
  }

  async recentForControl(
    meterIds: number[],
    maxAgeMs: number = env.controlTelemetryMaxAgeMs,
  ): Promise<Map<number, Readings>> {
    if (meterIds.length === 0) return new Map();
    const now = Date.now();
    const { rows } = await this.pool.query<{ meter_id: number; ts: Date; values_json: Record<string, unknown> | null }>(
      `select meter_id, ts, values_json from telemetry
       where meter_id = any($1::bigint[]) and ts >= $2 and ts <= $3`,
      [meterIds, new Date(now - maxAgeMs), new Date(now + CLOCK_SKEW_MS)],
    );
    return newestReadings(rows.map((r) => ({ meterId: r.meter_id, ts: r.ts, values: r.values_json ?? {} })));
  }

  async latestAll(): Promise<Map<number, TelemetryRow>> {
    // DISTINCT ON + the (meter_id, ts desc) index = one index row per meter
    const { rows } = await this.pool.query(
      `select distinct on (meter_id) meter_id, ts, active_power_kw, energy_import_kwh, values_json
       from telemetry order by meter_id, ts desc`,
    );
    const map = new Map<number, TelemetryRow>();
    for (const r of rows) {
      const json = (r.values_json ?? {}) as Record<string, number>;
      map.set(r.meter_id, {
        meterId: r.meter_id,
        ts: r.ts,
        values: {
          ...json,
          activePowerKw: r.active_power_kw ?? json.activePowerKw,
          energyImportKwh: r.energy_import_kwh ?? json.energyImportKwh,
        },
      });
    }
    return map;
  }

  // Raw rows for the recent range, the hourly continuous aggregate for the
  // range past the retention cutoff — the same split the reports use. Without
  // it a chart older than 90 days came back empty, on both stores.
  async history(
    meterId: number,
    from: Date,
    to: Date,
    bucketSec: number,
    powerKey?: string,
  ): Promise<HistoryPoint[]> {
    const cutoff = retentionCutoff();
    const parts: HistoryPoint[][] = [];
    if (from < cutoff) {
      parts.push(await this.historyFromHourly(meterId, from, to < cutoff ? to : aggregateUpperBound(cutoff), bucketSec, powerKey));
    }
    if (to >= cutoff) {
      parts.push(await this.historyRaw(meterId, from > cutoff ? from : cutoff, to, bucketSec, powerKey));
    }
    return mergeHistoryPoints(parts);
  }

  // Chart points from the aggregate (db/timescale/003). The rollup's
  // resolution is one hour, so a narrower bucket is widened rather than faked;
  // any range reaching past the cutoff is months long and asks for far wider
  // buckets anyway.
  private async historyFromHourly(
    meterId: number,
    from: Date,
    to: Date,
    bucketSec: number,
    powerKey?: string,
  ): Promise<HistoryPoint[]> {
    const bucket = Math.max(3600, bucketSec);
    const key = powerKey && /^[A-Za-z0-9_]+$/.test(powerKey) ? powerKey : "activePowerKw";
    // #20: one rollup column per PRIMARY_POWER_KEY, so a BESS or weather chart
    // survives the cutoff instead of going flat.
    const powerCol =
      key === "batteryPowerKw"
        ? "avg_battery_power_kw"
        : key === "irradianceWm2"
          ? "avg_irradiance_wm2"
          : "avg_power_kw";
    const { rows } = await this.pool.query(
      `select floor(extract(epoch from hour_start) / $4) * $4 as bucket,
              sum(${powerCol} * samples) / nullif(sum(samples), 0) as "powerKw",
              sum(avg_power_kw * samples) / nullif(sum(samples), 0) as "activePowerKw",
              sum(avg_voltage_l1 * samples) / nullif(sum(samples), 0) as "voltageL1",
              sum(avg_current_l1 * samples) / nullif(sum(samples), 0) as "currentL1",
              sum(avg_power_factor * samples) / nullif(sum(samples), 0) as "powerFactor",
              sum(avg_frequency_hz * samples) / nullif(sum(samples), 0) as "frequencyHz",
              max(energy_import_last) as "energyImportKwh",
              sum(samples)::int as samples
       from telemetry_hourly_energy
       where meter_id = $1 and hour_start >= $2::timestamptz and hour_start <= $3::timestamptz
       group by bucket order by bucket`,
      [meterId, from, to, bucket],
    );
    const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));
    return rows.map((r) => ({
      ts: new Date(Number(r.bucket) * 1000),
      powerKw: num(r.powerKw),
      activePowerKw: num(r.activePowerKw),
      voltageL1: num(r.voltageL1),
      currentL1: num(r.currentL1),
      powerFactor: num(r.powerFactor),
      frequencyHz: num(r.frequencyHz),
      energyImportKwh: num(r.energyImportKwh),
      samples: Number(r.samples),
    }));
  }

  private async historyRaw(
    meterId: number,
    from: Date,
    to: Date,
    bucketSec: number,
    powerKey?: string,
  ): Promise<HistoryPoint[]> {
    // #20: primary power key — column fast path, values_json for the rest.
    const key = powerKey && /^[A-Za-z0-9_]+$/.test(powerKey) ? powerKey : "activePowerKw";
    const powerExpr =
      key === "activePowerKw"
        ? `avg(active_power_kw)`
        : `avg((values_json->>'${key}')::double precision)`;
    const { rows } = await this.pool.query(
      `select (extract(epoch from time_bucket($4 * interval '1 second', ts)))::bigint as bucket,
              ${powerExpr} as "powerKw",
              avg(active_power_kw) as "activePowerKw",
              avg(voltage_l1) as "voltageL1",
              avg(current_l1) as "currentL1",
              avg(power_factor) as "powerFactor",
              avg(frequency_hz) as "frequencyHz",
              max(energy_import_kwh) as "energyImportKwh",
              count(*)::int as samples
       from telemetry
       where meter_id = $1 and ts >= $2 and ts <= $3
       group by bucket order by bucket`,
      [meterId, from, to, bucketSec],
    );
    return rows.map((r) => ({
      ts: new Date(Number(r.bucket) * 1000),
      powerKw: r.powerKw === null ? null : Number(r.powerKw),
      activePowerKw: r.activePowerKw === null ? null : Number(r.activePowerKw),
      voltageL1: r.voltageL1 === null ? null : Number(r.voltageL1),
      currentL1: r.currentL1 === null ? null : Number(r.currentL1),
      powerFactor: r.powerFactor === null ? null : Number(r.powerFactor),
      frequencyHz: r.frequencyHz === null ? null : Number(r.frequencyHz),
      energyImportKwh: r.energyImportKwh === null ? null : Number(r.energyImportKwh),
      samples: Number(r.samples),
    }));
  }

  async powerTrend(from: Date, bucketSec: number): Promise<TrendPoint[]> {
    const { rows } = await this.pool.query(
      `select (extract(epoch from time_bucket($2 * interval '1 second', ts)))::bigint as bucket,
              meter_id, avg(active_power_kw) as "avgKw"
       from telemetry
       where ts >= $1
       group by bucket, meter_id order by bucket`,
      [from, bucketSec],
    );
    return rows.map((r) => ({
      bucketSec: Number(r.bucket),
      meterId: r.meter_id,
      avgKw: r.avgKw === null ? null : Number(r.avgKw),
    }));
  }

  // §9.7: see TelemetryStore.lastChangeSince.
  async lastChangeSince(meterId: number, key: string, value: number, since: Date): Promise<Date | null> {
    assertValidMetricKeys([key]); // the whitelist IS the injection defence
    const col = COLUMN_BACKED_METRICS[key];
    const expr = col ?? `(values_json->>'${key}')::double precision`; // key is whitelisted above
    const { rows } = await this.pool.query(
      `select ts from telemetry
       where meter_id = $1 and ts >= $2::timestamptz
         and ${expr} is not null and ${expr} <> $3
       order by ts desc limit 1`,
      [meterId, since, value],
    );
    return rows[0]?.ts ? new Date(rows[0].ts) : null;
  }

  async firstEnergySince(meterId: number, from: Date): Promise<number | null> {
    const { rows } = await this.pool.query(
      `select energy_import_kwh as v from telemetry
       where meter_id = $1 and ts >= $2 and energy_import_kwh is not null
       order by ts asc limit 1`,
      [meterId, from],
    );
    return rows[0]?.v ?? null;
  }

  async firstEnergyAll(since: Date): Promise<Map<number, number>> {
    // #13: counter key per device type — column for meters, values_json
    // counters for inverters (energyTotalKwh) and BESS (dischargeEnergyTotalKwh).
    const { rows } = await this.pool.query(
      `select distinct on (meter_id) meter_id,
         coalesce(energy_import_kwh,
                  (values_json->>'energyTotalKwh')::double precision,
                  (values_json->>'dischargeEnergyTotalKwh')::double precision) as e
       from telemetry where ts >= $1
       order by meter_id, ts asc`,
      [since],
    );
    const map = new Map<number, number>();
    for (const r of rows) if (r.e !== null) map.set(r.meter_id, Number(r.e));
    return map;
  }

  // Days newer than the raw-retention cutoff are computed from raw rows; older
  // days are rebuilt from the telemetry_hourly continuous aggregate, because
  // 001_init.sql's retention policy has already dropped the raw chunks. Before
  // this split the Timescale store returned an EMPTY report for anything past
  // 90 days while the MySQL store returned data — same API, different answer.
  // Ranges straddling the cutoff are split and merged per day (merge.ts).
  async dailyReport(meterId: number, from: Date, to: Date, opts?: DailyReportOpts): Promise<DailyReportRow[]> {
    const cutoff = retentionCutoff();
    const parts: DailyReportRow[][] = [];
    if (from < cutoff) {
      parts.push(await this.dailyReportFromHourly(meterId, from, to < cutoff ? to : aggregateUpperBound(cutoff), opts));
    }
    if (to >= cutoff) {
      parts.push(await this.dailyReportRaw(meterId, from > cutoff ? from : cutoff, to, opts));
    }
    return mergeDayRows(parts);
  }

  // Day bucket expression, shared by the raw and the hourly query. `col` is the
  // timestamp column of the source relation. Boundaries are inlined as literal
  // timestamps rather than bound: the CASE arm count varies per request, and
  // the values are ISO strings produced by the server from its own Date
  // objects (v7/C8) — never caller text.
  private dayBucketExpr(col: string, opts?: DailyReportOpts): string {
    if (!opts?.dayBuckets?.length) return `floor(extract(epoch from ${col}) / 86400)`;
    return (
      "case " +
      opts.dayBuckets
        .map(
          (b) =>
            `when ${col} >= '${b.startUtc.toISOString()}'::timestamptz and ${col} < '${b.endUtc.toISOString()}'::timestamptz then '${b.label}'`,
        )
        .join(" ") +
      " else null end"
    );
  }

  private mapDayRows(rows: Record<string, unknown>[], localMode: boolean): DailyReportRow[] {
    return rows
      .filter((r) => r.dayBucket !== null)
      .map((r) => ({
        day: localMode
          ? String(r.dayBucket)
          : new Date(Number(r.dayBucket) * 86_400_000).toISOString().slice(0, 10),
        importKwh: r.importKwh === null ? null : Math.round(Number(r.importKwh) * 100) / 100,
        exportKwh: r.exportKwh === null ? null : Math.round(Number(r.exportKwh) * 100) / 100,
        maxDemandKw: r.maxDemand === null ? null : Math.round(Number(r.maxDemand) * 100) / 100,
        // #21: derived-from-active-power marker (no demand register samples)
        demandDerived: Number(r.demandSamples ?? 0) === 0 && r.maxDemand !== null,
        counterReset: r.counterReset === true,
        avgPowerFactor: r.avgPf === null ? null : Math.round(Number(r.avgPf) * 1000) / 1000,
        samples: Number(r.samples),
      }));
  }

  private async dailyReportRaw(meterId: number, from: Date, to: Date, opts?: DailyReportOpts): Promise<DailyReportRow[]> {
    // v7/C7: same non-negative-delta logic as the MySQL store (window function
    // over raw rows — the continuous aggregate's min/max can't express resets).
    // Days are UTC epoch buckets (#8 parity with the MySQL store).
    const bucket = this.dayBucketExpr("ts", opts);
    const { rows } = await this.pool.query(
      `with ordered as (
         select ts, energy_import_kwh as e, energy_export_kwh as x,
                lag(energy_import_kwh) over (order by ts) as e_prev,
                lag(energy_export_kwh) over (order by ts) as x_prev,
                coalesce(demand_kw, active_power_kw) as demand,
                demand_kw as demand_raw, power_factor as pf
         from telemetry
         where meter_id = $1 and ts >= $2::timestamptz and ts <= $3::timestamptz
       )
       select ${bucket} as "dayBucket",
              sum(greatest(e - e_prev, 0)) as "importKwh",
              sum(greatest(x - x_prev, 0)) as "exportKwh",
              bool_or(e - e_prev < -0.001 or x - x_prev < -0.001) as "counterReset",
              max(demand) as "maxDemand",
              count(demand_raw) as "demandSamples",
              avg(pf) as "avgPf",
              count(*) as samples
       from ordered
       group by "dayBucket"
       order by "dayBucket"`,
      [meterId, from, to],
    );
    return this.mapDayRows(rows, !!opts?.dayBuckets?.length);
  }

  // Same report shape, rebuilt from telemetry_hourly_energy (db/timescale/002).
  // Energy per day = the stored intra-hour delta PLUS the inter-hour delta
  // between each hour's first counter and the previous hour's last, so counter
  // resets stay safe exactly like the raw query — identical math to the MySQL
  // store's dailyReportFromHourly, over the continuous aggregate instead of a
  // rollup table.
  private async dailyReportFromHourly(
    meterId: number,
    from: Date,
    to: Date,
    opts?: DailyReportOpts,
  ): Promise<DailyReportRow[]> {
    const bucket = this.dayBucketExpr("ts", opts);
    const { rows } = await this.pool.query(
      `with ordered as (
         select hour_start as ts,
                energy_import_delta_kwh as e_intra,
                energy_export_delta_kwh as x_intra,
                energy_import_first as e_first,
                energy_export_first as x_first,
                lag(energy_import_last) over (order by hour_start) as e_prev_last,
                lag(energy_export_last) over (order by hour_start) as x_prev_last,
                max_demand_kw as demand,
                demand_samples as demand_n,
                avg_power_factor as pf,
                samples,
                counter_reset as cr
         from telemetry_hourly_energy
         where meter_id = $1 and hour_start >= $2::timestamptz and hour_start <= $3::timestamptz
       )
       select ${bucket} as "dayBucket",
              sum(coalesce(e_intra, 0) + greatest(coalesce(e_first - e_prev_last, 0), 0)) as "importKwh",
              sum(coalesce(x_intra, 0) + greatest(coalesce(x_first - x_prev_last, 0), 0)) as "exportKwh",
              coalesce(bool_or(cr or e_first - e_prev_last < -0.001 or x_first - x_prev_last < -0.001), false) as "counterReset",
              max(demand) as "maxDemand",
              sum(demand_n) as "demandSamples",
              sum(pf * samples) / nullif(sum(samples), 0) as "avgPf",
              sum(samples) as samples
       from ordered
       group by "dayBucket"
       order by "dayBucket"`,
      [meterId, from, to],
    );
    return this.mapDayRows(rows, !!opts?.dayBuckets?.length);
  }

  // v8/D2: settlement energy intervals (same shape/semantics as the MySQL
  // store): raw rows for the recent range, hourly aggregates past the raw
  // retention cutoff, merged where a bucket straddles the two.
  async energyIntervals(meterId: number, from: Date, to: Date, bucketMin: number): Promise<EnergyIntervalBucket[]> {
    const cutoff = retentionCutoff();
    const parts: EnergyIntervalBucket[][] = [];
    if (from < cutoff) {
      parts.push(await this.energyIntervalsHourly(meterId, from, to < cutoff ? to : aggregateUpperBound(cutoff), bucketMin));
    }
    if (to >= cutoff) {
      parts.push(await this.energyIntervalsRaw(meterId, from > cutoff ? from : cutoff, to, bucketMin));
    }
    return mergeEnergyBuckets(parts);
  }

  private async energyIntervalsRaw(meterId: number, from: Date, to: Date, bucketMin: number): Promise<EnergyIntervalBucket[]> {
    const bucketSec = bucketMin * 60;
    const { rows } = await this.pool.query(
      `with ordered as (
         select ts,
                coalesce(energy_import_kwh, (values_json->>'energyImportKwh')::double precision) as e,
                coalesce(energy_export_kwh, (values_json->>'energyExportKwh')::double precision) as x,
                lag(coalesce(energy_import_kwh, (values_json->>'energyImportKwh')::double precision)) over (order by ts) as e_prev,
                lag(coalesce(energy_export_kwh, (values_json->>'energyExportKwh')::double precision)) over (order by ts) as x_prev,
                coalesce(active_power_kw, (values_json->>'activePowerKw')::double precision) as p
         from telemetry
         where meter_id = $1 and ts >= $2::timestamptz and ts <= $3::timestamptz
       )
       select floor(extract(epoch from ts) / ${bucketSec}) as b,
              sum(greatest(e - e_prev, 0)) as "importKwh",
              sum(greatest(x - x_prev, 0)) as "exportKwh",
              bool_or(e - e_prev < -0.001 or x - x_prev < -0.001) as "counterReset",
              avg(p) as "avgPower",
              count(*) as samples
       from ordered
       group by b
       order by b`,
      [meterId, from, to],
    );
    return rows.map((r) => ({
      bucketStartSec: Number(r.b) * bucketSec,
      importKwh: r.importKwh === null ? null : Math.round(Number(r.importKwh) * 1000) / 1000,
      exportKwh: r.exportKwh === null ? null : Math.round(Number(r.exportKwh) * 1000) / 1000,
      avgPowerKw: r.avgPower === null ? null : Math.round(Number(r.avgPower) * 1000) / 1000,
      samples: Number(r.samples),
      estimated: r.counterReset === true,
    }));
  }

  private async energyIntervalsHourly(meterId: number, from: Date, to: Date, bucketMin: number): Promise<EnergyIntervalBucket[]> {
    const hourFloor = new Date(Math.floor(from.getTime() / 3_600_000) * 3_600_000);
    if (bucketMin >= 60) {
      const bucketSec = bucketMin * 60;
      const { rows } = await this.pool.query(
        `with ordered as (
           select hour_start as ts,
                  energy_import_delta_kwh as e_intra,
                  energy_export_delta_kwh as x_intra,
                  energy_import_first as e_first,
                  energy_export_first as x_first,
                  lag(energy_import_last) over (order by hour_start) as e_prev_last,
                  lag(energy_export_last) over (order by hour_start) as x_prev_last,
                  avg_power_kw as p,
                  samples,
                  counter_reset as cr
           from telemetry_hourly_energy
           where meter_id = $1 and hour_start >= $2::timestamptz and hour_start < $3::timestamptz
         )
         select floor(extract(epoch from ts) / ${bucketSec}) as b,
                sum(coalesce(e_intra, 0) + greatest(coalesce(e_first - e_prev_last, 0), 0)) as "importKwh",
                sum(coalesce(x_intra, 0) + greatest(coalesce(x_first - x_prev_last, 0), 0)) as "exportKwh",
                coalesce(bool_or(cr or e_first - e_prev_last < -0.001 or x_first - x_prev_last < -0.001), false) as "counterReset",
                sum(p * samples) / nullif(sum(samples), 0) as "avgPower",
                sum(samples) as samples
           from ordered
           group by b
           order by b`,
        [meterId, hourFloor, to],
      );
      return rows.map((r) => ({
        bucketStartSec: Number(r.b) * bucketSec,
        importKwh: r.importKwh === null ? null : Math.round(Number(r.importKwh) * 1000) / 1000,
        exportKwh: r.exportKwh === null ? null : Math.round(Number(r.exportKwh) * 1000) / 1000,
        avgPowerKw: r.avgPower === null ? null : Math.round(Number(r.avgPower) * 1000) / 1000,
        samples: Number(r.samples),
        estimated: r.counterReset === true,
      }));
    }
    // Sub-hour buckets over the aggregated range: the rollup destroyed that
    // resolution, so spread each hour evenly and mark every bucket estimated
    // (same contract as the MySQL store).
    const perHour = await this.energyIntervalsHourly(meterId, hourFloor, to, 60);
    const sub = 60 / bucketMin;
    const out: EnergyIntervalBucket[] = [];
    for (const h of perHour) {
      for (let i = 0; i < sub; i++) {
        out.push({
          bucketStartSec: h.bucketStartSec + i * bucketMin * 60,
          importKwh: h.importKwh === null ? null : Math.round((h.importKwh / sub) * 1000) / 1000,
          exportKwh: h.exportKwh === null ? null : Math.round((h.exportKwh / sub) * 1000) / 1000,
          avgPowerKw: h.avgPowerKw,
          samples: Math.round(h.samples / sub),
          estimated: true,
        });
      }
    }
    return out;
  }

  // audit wave 4 (Task 4): multi-metric bucketed series (same shape/semantics
  // as the MySQL store). Keys are validated against METRIC_KEY_RE BEFORE any
  // interpolation — the whitelist IS the injection defence (keys are
  // identifiers, not bind values). Column-backed keys AVG the real indexed
  // column; other keys read values_json. Only non-empty buckets are returned.
  async metricSeries(meterId: number, from: Date, to: Date, bucketSec: number, keys: string[]): Promise<MetricSeriesBucket[]> {
    assertValidMetricKeys(keys);
    if (!Number.isInteger(bucketSec) || bucketSec <= 0) throw new Error("bucketSec must be a positive integer");
    const unique = [...new Set(keys)];
    if (unique.length === 0) return [];
    const avgExprs = unique.map((k) => {
      const col = COLUMN_BACKED_METRICS[k];
      const inner = col ?? `(values_json->>'${k}')::double precision`; // k is whitelisted above
      return `avg(${inner}) as "${k}"`;
    });
    const { rows } = await this.pool.query(
      `select floor(extract(epoch from ts) / ${bucketSec}) as b, count(*)::int as samples, ${avgExprs.join(", ")}
       from telemetry
       where meter_id = $1 and ts >= $2::timestamptz and ts <= $3::timestamptz
       group by b
       order by b`,
      [meterId, from, to],
    );
    return rows.map((r) => ({
      bucketStartSec: Number(r.b) * bucketSec,
      values: Object.fromEntries(unique.map((k) => [k, r[k] == null ? null : Number(r[k])])),
      samples: Number(r.samples),
    }));
  }

  async deleteMeterData(meterIds: number[]): Promise<{ raw: number; rollups: number }> {
    if (meterIds.length === 0) return { raw: 0, rollups: 0 };
    // Raw rows, compressed chunks included: TimescaleDB 2.11+ deletes from
    // those directly, and segmenting by meter_id makes each one whole segments.
    // Counted first rather than read off the DELETE: when whole compressed
    // batches are dropped, the reported row count is not something to put in
    // a deletion record.
    const before = await this.pool.query(
      "select count(*)::bigint as n from telemetry where meter_id = any($1::bigint[])",
      [meterIds],
    );
    await this.pool.query("delete from telemetry where meter_id = any($1::bigint[])", [meterIds]);
    // The continuous aggregates are not refreshed to get rid of the rest —
    // refreshing a range whose raw chunks retention has already dropped wipes
    // that range from the aggregate for EVERY meter. The rows are deleted
    // from each aggregate's materialization hypertable instead, by meter.
    let rollups = 0;
    const { rows: caggs } = await this.pool.query(
      `select materialization_hypertable_schema as s, materialization_hypertable_name as n
         from timescaledb_information.continuous_aggregates
        where hypertable_name = 'telemetry'`,
    );
    const ident = (v: string) => `"${v.replace(/"/g, '""')}"`;
    for (const c of caggs as Array<{ s: string; n: string }>) {
      const r = await this.pool.query(`delete from ${ident(c.s)}.${ident(c.n)} where meter_id = any($1::bigint[])`, [
        meterIds,
      ]);
      rollups += r.rowCount ?? 0;
    }
    return { raw: Number(before.rows[0]?.n ?? 0), rollups };
  }

  async sampleCount(meterIds: number[], since: Date): Promise<number> {
    if (meterIds.length === 0) return 0;
    const { rows } = await this.pool.query(
      "select count(*)::bigint as n from telemetry where meter_id = any($1::bigint[]) and ts >= $2::timestamptz",
      [meterIds, since],
    );
    return Number(rows[0]?.n ?? 0);
  }

  async *exportRaw(meterIds: number[], from: Date, to: Date, pageSize = 5_000): AsyncGenerator<Record<string, unknown>[]> {
    if (meterIds.length === 0) return;
    // A server-side cursor rather than keyset pages: this table has no id
    // column and (meter_id, ts) is not unique — at-least-once ingestion can
    // store the same sample twice — so a keyset page boundary that falls
    // between duplicates would silently skip one. The cursor reads one
    // consistent snapshot, in order, a page at a time.
    const client = await this.pool.connect();
    let finished = false;
    try {
      await client.query("begin read only");
      await client.query(
        `declare export_cur no scroll cursor for
           select * from telemetry
            where meter_id = any($1::bigint[]) and ts >= $2::timestamptz and ts <= $3::timestamptz
            order by ts asc, meter_id asc`,
        [meterIds, from, to],
      );
      for (;;) {
        const { rows } = await client.query(`fetch forward ${Math.max(1, Math.floor(pageSize))} from export_cur`);
        if (rows.length === 0) break;
        yield rows.map(asExported);
      }
      await client.query("commit");
      finished = true;
    } finally {
      // Also reached when the caller stops iterating early. A client handed
      // back to the pool inside an open transaction would run the next
      // caller's queries in it, so it is rolled back first — and destroyed
      // rather than reused if even that fails.
      let broken = false;
      if (!finished) broken = await client.query("rollback").then(() => false, () => true);
      client.release(broken);
    }
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}
