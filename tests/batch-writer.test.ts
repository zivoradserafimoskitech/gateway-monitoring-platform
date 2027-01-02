// What arrives from the devices on its way into the store: nothing is lost
// while the database is away, when the process ends, or because of one sample
// that the database does not accept.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StateChange, TelemetryRow, TelemetryStore } from "../api/telemetry/types";
import { BatchWriter, type WriterSettings } from "../api/telemetry/writer";

const T = Date.parse("2026-12-01T00:00:00Z");
const row = (i: number, values: Record<string, number> = { activePowerKw: i }): TelemetryRow => ({ meterId: i, ts: new Date(T + i), values });

/** A database that can be away, and that does not like some samples. */
class Store {
  written: TelemetryRow[] = [];
  batches: number[] = [];
  away = false;
  refuses = (_: TelemetryRow) => false;
  hold: Promise<void> | null = null;
  changes: StateChange[] = [];

  async writeBatch(rows: TelemetryRow[]): Promise<StateChange[]> {
    await this.hold;
    if (this.away) throw new Error("connect ECONNREFUSED");
    if (rows.some(this.refuses)) throw new Error("Data too long for column");
    this.written.push(...rows);
    this.batches.push(rows.length);
    return this.changes;
  }
  async probe(): Promise<void> {
    if (this.away) throw new Error("connect ECONNREFUSED");
  }
  get ids(): number[] {
    return this.written.map((r) => r.meterId);
  }
}

const numbers = (n: number, from = 0) => Array.from({ length: n }, (_, i) => from + i);

describe("samples on their way into the store", () => {
  let dir: string;
  let store: Store;
  const open: BatchWriter[] = [];
  const writer = (own: { walDir?: string } & Partial<WriterSettings> = {}, into = store, changed?: (changes: StateChange[]) => void) => {
    const w = new BatchWriter(into as unknown as TelemetryStore, { walDir: dir, flushMs: 60_000, ...own }, changed);
    open.push(w);
    return w;
  };
  const files = () => fs.readdirSync(dir).filter((f) => f.startsWith("f-") || f === "pending.jsonl");

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "writer-"));
    store = new Store();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
  });
  afterEach(async () => {
    store.away = false;
    store.hold = null;
    for (const w of open.splice(0)) await w.drain(1000);
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("say which states have changed, once they are stored", async () => {
    const told: StateChange[][] = [];
    const w = writer({}, store, (changes) => told.push(changes));
    w.push(row(1));
    await w.flush();
    expect(told).toEqual([]); // none has
    store.changes = [{ meterId: 2, metric: "statusCode", at: T, was: 0, value: 1 }];
    store.away = true;
    w.push(row(2));
    await w.flush();
    expect(told).toEqual([]);
    store.away = false;
    await w.flush();
    await vi.waitFor(() => expect(told).toEqual([store.changes]), 5_000);
  });

  it("go in together, and leave no file behind", async () => {
    const w = writer({ batch: 10 });
    for (const i of numbers(25)) w.push(row(i));
    expect(files()).toContain("pending.jsonl");
    await w.flush();
    expect(store.ids.sort((a, b) => a - b)).toEqual(numbers(25));
    expect(store.batches).toEqual([10, 10, 5]);
    expect(store.written[0]).toEqual(row(0));
    expect(files()).toEqual([]);
    expect(w.stats).toMatchObject({ rowsWritten: 25, flushes: 3, queueLength: 0, segments: 0, onDiskBytes: 0, dropped: 0, refused: 0, stuckSince: null });
  });

  it("go in by themselves after a moment", async () => {
    const w = writer({ flushMs: 20 });
    w.push(row(1));
    await vi.waitFor(() => expect(store.ids).toEqual([1]));
    expect(w.stats.queueLength).toBe(0);
  });

  it("wait while the database is away, each written once when it is back", async () => {
    const w = writer({ batch: 10 });
    store.away = true;
    for (const i of numbers(15)) w.push(row(i));
    await w.flush();
    expect(w.stats).toMatchObject({ rowsWritten: 0, queueLength: 15, lastError: "connect ECONNREFUSED" });
    expect(w.stats.stuckSince).toBeGreaterThan(Date.now() - 5_000);
    for (const i of numbers(5, 15)) w.push(row(i));
    await w.flush();
    expect(w.stats.retries).toBeGreaterThanOrEqual(2);
    store.away = false;
    await w.flush();
    expect(store.ids.sort((a, b) => a - b)).toEqual(numbers(20));
    expect(w.stats).toMatchObject({ rowsWritten: 20, queueLength: 0, dropped: 0, refused: 0, stuckSince: null });
  });

  it("are known to be stuck when the database does not say anything at all", async () => {
    vi.useFakeTimers();
    try {
      let goOn = () => {};
      store.hold = new Promise((resolve) => (goOn = resolve));
      const w = writer({ flushMs: 1000 });
      const began = Date.now();
      w.push(row(1));
      await vi.advanceTimersByTimeAsync(29_000);
      expect(w.stats).toMatchObject({ stuckSince: null, queueLength: 1 });
      w.push(row(2));
      await vi.advanceTimersByTimeAsync(3_000);
      expect(w.stats).toMatchObject({ stuckSince: began + 1000, queueLength: 2, lastError: "no answer" });
      goOn();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(store.ids).toEqual([1, 2]); // once each
      expect(w.stats).toMatchObject({ stuckSince: null, queueLength: 0, rowsWritten: 2 });
    } finally {
      vi.useRealTimers();
    }
  });

  it("are all stored but the one that the database refuses, which is kept to look at", async () => {
    const w = writer({ batch: 100 });
    store.refuses = (r) => r.meterId === 37;
    for (const i of numbers(64)) w.push(row(i));
    await w.flush();
    expect(store.ids.sort((a, b) => a - b)).toEqual(numbers(64).filter((i) => i !== 37));
    expect(w.stats).toMatchObject({ rowsWritten: 63, refused: 1, queueLength: 0, lastError: "Data too long for column" });
    const kept = fs.readFileSync(path.join(dir, "refused.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as unknown);
    expect(kept).toEqual([{ ...row(37), ts: new Date(T + 37).toISOString(), error: "Data too long for column" }]);
  });

  it("are never put aside because the database was away for them", async () => {
    const w = writer();
    w.push(row(1));
    store.away = true;
    for (let i = 0; i < 4; i++) await w.flush();
    expect(w.stats).toMatchObject({ refused: 0, queueLength: 1 });
    store.away = false;
    await w.flush();
    expect(store.ids).toEqual([1]);
  });

  it("outlive the process that took them in", async () => {
    // The next process may start in the very moment in which this one made a file.
    const clock = vi.spyOn(Date, "now").mockReturnValue(T);
    const before = new Store();
    before.hold = new Promise(() => undefined); // it was killed while it wrote
    const killed = writer({ batch: 10 }, before);
    for (const i of numbers(24)) killed.push(row(i));
    const without: TelemetryRow = { ...row(24, {}), rejected: { activePowerKw: ["none", null], socPercent: ["range", 655.35] } };
    killed.push(without);
    const left = fs.mkdtempSync(path.join(os.tmpdir(), "writer-"));
    fs.cpSync(dir, left, { recursive: true });
    fs.appendFileSync(path.join(left, "pending.jsonl"), '{"meterId":99,"ts":"2026-12-'); // … in the middle of a line
    const next = writer({ walDir: left });
    clock.mockRestore();
    await next.flush();
    await vi.waitFor(() => expect(next.stats.segments).toBe(0));
    expect(store.ids.sort((a, b) => a - b)).toEqual(numbers(25));
    expect(store.written.find((r) => r.meterId === 7)).toEqual(row(7));
    expect(store.written.find((r) => r.meterId === 24)).toEqual(without);
    expect(fs.readdirSync(left)).toEqual([]);
    fs.rmSync(left, { recursive: true });
  });

  it("stay in their files when there are more than fit in memory", async () => {
    const w = writer({ batch: 10, inMemory: 50 });
    store.away = true;
    for (const i of numbers(500)) w.push(row(i));
    await w.flush();
    expect(w.stats.queueLength).toBeLessThanOrEqual(50);
    expect(w.stats).toMatchObject({ dropped: 0, segments: 50 });
    expect(w.stats.onDiskBytes).toBeGreaterThan(500 * 40);
    store.away = false;
    await w.flush();
    await vi.waitFor(() => expect(w.stats.segments).toBe(0));
    expect(store.ids.sort((a, b) => a - b)).toEqual(numbers(500));
    expect(files()).toEqual([]);
  });

  it("go in with the newest first: they are what decisions are made from", async () => {
    store.away = true;
    const w = writer({ batch: 10, inMemory: 10 });
    for (const i of numbers(40)) w.push(row(i));
    await w.flush();
    store.away = false;
    await w.flush();
    await vi.waitFor(() => expect(w.stats.segments).toBe(0));
    expect(store.ids.slice(0, 10)).toEqual(numbers(10, 30));
  });

  it("make room for newer ones, the oldest first, and are counted", async () => {
    store.away = true;
    const onDisk = writer({ batch: 10, inMemory: 20, onDiskMb: 0.002 });
    for (const i of numbers(100)) onDisk.push(row(i));
    await onDisk.flush();
    expect(onDisk.stats.onDiskBytes).toBeLessThanOrEqual(2_000);
    const { dropped } = onDisk.stats;
    expect(dropped).toBeGreaterThan(0);
    store.away = false;
    await onDisk.flush();
    await vi.waitFor(() => expect(onDisk.stats.segments).toBe(0));
    // The one that was being written at the time may be among them.
    expect(store.ids.length).toBe(100 - dropped);
    expect(store.ids.sort((a, b) => a - b).slice(-20)).toEqual(numbers(20, 80));
  });

  it("make room in memory where there are no files", async () => {
    store.away = true;
    const w = writer({ walDir: "", batch: 10, inMemory: 50 });
    for (const i of numbers(200)) w.push(row(i));
    await w.flush();
    expect(w.stats.queueLength).toBeLessThanOrEqual(50);
    expect(w.stats.dropped).toBe(200 - w.stats.queueLength);
    expect(w.stats).toMatchObject({ segments: 0, onDiskBytes: 0 });
    store.away = false;
    await w.flush();
    expect(Math.max(...store.ids)).toBe(199);
  });

  it("lose what is not a number, and only that", async () => {
    const w = writer();
    w.push(row(1, { activePowerKw: 5, powerFactor: Number.NaN, currentL1: Number.POSITIVE_INFINITY }));
    w.push({ meterId: 2, ts: new Date(Number.NaN), values: { activePowerKw: 1 } });
    await w.flush();
    expect(store.written).toEqual([row(1, { activePowerKw: 5 })]);
  });

  it("are written before the process ends, if that does not take too long", async () => {
    const quick = writer();
    for (const i of numbers(7)) quick.push(row(i));
    await quick.drain();
    expect(store.ids).toEqual(numbers(7));

    store.hold = new Promise(() => undefined);
    const slow = writer();
    slow.push(row(8));
    const started = Date.now();
    await slow.drain(300);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(files()).toHaveLength(1); // for the next process
  });
});
