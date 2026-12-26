// recentForControl: what a control decision may be based on. Both stores give
// the newest value of each metric with its own time, and nothing that is too
// old, or from the future. The databases are stand-ins; the queries run for
// real in tests/ems-live.test.ts and tests/timescale-aggregates.test.ts.
import { describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ rows: [] as Array<Record<string, unknown>>, queries: [] as unknown[][] }));
vi.mock("../queries/connection", () => {
  const db = { select: () => ({ from: () => ({ where: async () => state.rows }) }) };
  return { getDb: () => db, createWriteDb: () => db };
});

import { newestReadings } from "./merge";
import { MySqlTelemetryStore } from "./mysql-store";
import { TimescaleTelemetryStore } from "./timescale-store";

const T = Date.parse("2026-12-01T10:00:00Z");
const at = (s: number) => new Date(T + s * 1000);

describe("the newest reading of each metric", () => {
  it("may come from different samples of a device that reports in parts", () => {
    const r = newestReadings([
      { meterId: 1, ts: at(0), values: { socPercent: 55, activePowerKw: 10 } },
      { meterId: 1, ts: at(30), values: { activePowerKw: 12 } },
      { meterId: 1, ts: at(20), values: { socPercent: 56 } },
      { meterId: 2, ts: at(5), values: { activePowerKw: -3 } },
    ]);
    expect(r.get(1)).toEqual({ socPercent: { value: 56, at: T + 20_000 }, activePowerKw: { value: 12, at: T + 30_000 } });
    expect(r.get(2)).toEqual({ activePowerKw: { value: -3, at: T + 5_000 } });
  });

  it("is a number, or nothing", () => {
    const r = newestReadings([
      { meterId: 1, ts: at(0), values: { socPercent: 55 } },
      { meterId: 1, ts: at(1), values: { socPercent: null, status: "ok", power: NaN } },
    ]);
    expect(r.get(1)).toEqual({ socPercent: { value: 55, at: T } });
  });
});

describe("both stores", () => {
  it("read the same way, and ask nothing for no devices", async () => {
    const values = { socPercent: 55 };
    state.rows = [{ meterId: 1, ts: at(0), values: JSON.stringify(values) }];
    const mysql = new MySqlTelemetryStore();
    expect((await mysql.recentForControl([1])).get(1)).toEqual({ socPercent: { value: 55, at: T } });

    const timescale = new TimescaleTelemetryStore("postgres://unused:5432/unused");
    (timescale as unknown as { pool: unknown }).pool = {
      query: async (...args: unknown[]) => {
        state.queries.push(args);
        return { rows: [{ meter_id: 1, ts: at(0), values_json: values }] };
      },
    };
    expect((await timescale.recentForControl([1])).get(1)).toEqual({ socPercent: { value: 55, at: T } });
    state.queries = [];
    expect((await timescale.recentForControl([])).size).toBe(0);
    expect(state.queries).toEqual([]);
  });
});
