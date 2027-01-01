// From samples to energies, averages and current values: on both stores, with
// the same tests, because both must give the same answers.
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { deviceValues, meters, orgs, telemetrySummaries } from "@db/schema";
import { MYSQL_TEST_URL, createTestDatabase } from "./helpers/database";
import { TIMESCALE_TEST_URL, createTimescaleDatabase } from "./helpers/timescale";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
/** The beginning of the current hour, minus one day: all of it has passed. */
const T = Math.floor(Date.now() / HOUR) * HOUR - DAY;

for (const kind of ["mysql", "timescale"] as const) {
  describe.skipIf(!MYSQL_TEST_URL || (kind === "timescale" && !TIMESCALE_TEST_URL))(`measurements in ${kind}`, () => {
    let mysql: Awaited<ReturnType<typeof createTestDatabase>>;
    let timescale: Awaited<ReturnType<typeof createTimescaleDatabase>> | undefined;
    let store: ReturnType<(typeof import("../api/telemetry/store"))["getTelemetryStore"]>;
    let measured: typeof import("../api/telemetry/measured");
    let upkeep: (typeof import("../api/telemetry/upkeep"))["upkeep"];
    let db: ReturnType<(typeof import("../api/queries/connection"))["getDb"]>;

    beforeAll(async () => {
      vi.resetModules();
      mysql = await createTestDatabase(`measured_${kind}`);
      if (kind === "timescale") timescale = await createTimescaleDatabase("measured");
      process.env.TELEMETRY_STORE = kind;
      if (timescale) process.env.TIMESCALE_URL = timescale.url;
      store = (await import("../api/telemetry/store")).getTelemetryStore();
      measured = await import("../api/telemetry/measured");
      ({ upkeep } = await import("../api/telemetry/upkeep"));
      db = (await import("../api/queries/connection")).getDb();
      await db.insert(meters).values(
        Array.from({ length: 14 }, (_, i) => i + 1).map((id) => ({ id, gatewayId: 1, modbusAddress: id, name: `Device ${id}`, model: "X", orgId: id === 8 ? 2 : 1 })),
      );
      await db.insert(orgs).values([{ id: 1, name: "A" }, { id: 2, name: "B", telemetryRawDays: 5 }]).onDuplicateKeyUpdate({ set: { telemetryRawDays: null } });
      await db.update(orgs).set({ telemetryRawDays: 5 }).where(eq(orgs.id, 2));
    });
    afterAll(async () => {
      await store.close();
      await timescale?.drop();
      await mysql.drop();
      delete process.env.TIMESCALE_URL;
      delete process.env.TELEMETRY_STORE;
    });

    /** One sample a minute: 60 kW, so 1 kWh a minute. */
    const minutes = (meterId: number, from: number, n: number, start = 1000) =>
      Array.from({ length: n }, (_, i) => ({ meterId, ts: new Date(from + i * MIN), values: { activePowerKw: 60, energyImportKwh: start + i } }));
    const meter = (id: number) => ({ id, deviceType: "meter" });
    /** What one device took from the grid in each of these times. */
    const taken = async (id: number, edges: number[]) => (await measured.energyOf([meter(id)], edges)).get(id)!.map((e) => e.importKwh!);
    const summaries = (id: number, from = T, to = T + DAY) => store.summaries([id], from, to, { counters: true, stats: ["activePowerKw"] });

    it("knows the newest value of every metric, whatever order the samples come in", async () => {
      const now = Date.now();
      await store.writeBatch([
        { meterId: 7, ts: new Date(now - 60_000), values: { socPercent: 55, activePowerKw: 1 } },
        { meterId: 7, ts: new Date(now - 10_000), values: { activePowerKw: 2 } },
      ]);
      // one that was under way for longer, and one with a wrong clock
      await store.writeBatch([
        { meterId: 7, ts: new Date(now - 300_000), values: { socPercent: 10, dcVoltage: 700 } },
        { meterId: 7, ts: new Date(now + 600_000), values: { activePowerKw: 99 } },
      ]);
      const readings = (await measured.newestReadings([7, 6])).get(7)!;
      expect(Object.fromEntries(Object.entries(readings).map(([k, r]) => [k, r.value]))).toEqual({ socPercent: 55, activePowerKw: 2, dcVoltage: 700 });
      expect(Math.abs(readings.socPercent.at - (now - 60_000))).toBeLessThan(1000);
      // what came with the last ones is how things are; the rest is history
      await store.writeBatch([{ meterId: 7, ts: new Date(now - 20 * MIN), values: { demandKw: 9 } }]);
      const all = (await measured.newestOf([7])).get(7);
      expect(["activePowerKw", "socPercent", "dcVoltage", "demandKw", "voltageL1"].map((key) => measured.currentValue(all, key))).toEqual([2, 55, 700, null, null]);
      expect(measured.currentValue(undefined, "activePowerKw")).toBeNull();
      const recent = await measured.recentReadings([7, 6], 120_000);
      expect(Object.keys(recent.get(7)!).sort()).toEqual(["activePowerKw", "socPercent"]);
      expect(recent.has(6)).toBe(false);
    });

    it("knows what a device could not say, and since when", async () => {
      const now = Math.floor(Date.now() / 1000) * 1000;
      const at = (seconds: number) => new Date(now + seconds * 1000);
      const known = async () => {
        const { readings, rejected } = (await measured.newestOf([14])).get(14)!;
        return [Object.fromEntries(Object.entries(readings).map(([k, r]) => [k, r.value])), Object.fromEntries(Object.entries(rejected).map(([k, r]) => [k, [(r.at - now) / 1000, r.reason, r.value]]))];
      };
      const before = await store.sampleCount([14], new Date(0));
      // It answers, and has no value at all: that is no sample.
      await store.writeBatch([{ meterId: 14, ts: at(-50), values: {}, rejected: { activePowerKw: ["none", null] } }]);
      expect(await known()).toEqual([{}, { activePowerKw: [-50, "none", null] }]);
      expect(measured.answeredAt((await measured.newestOf([14])).get(14)!)).toBe(now - 50_000);
      expect(await store.sampleCount([14], new Date(0))).toBe(before);
      await store.writeBatch([
        { meterId: 14, ts: at(-40), values: { socPercent: 50 }, rejected: { activePowerKw: ["refused", null] } },
        { meterId: 14, ts: at(-30), values: { activePowerKw: 5 }, rejected: { socPercent: ["range", 3200] } },
      ]);
      expect(await known()).toEqual([{ socPercent: 50, activePowerKw: 5 }, { socPercent: [-30, "range", 3200] }]);
      // One value that makes no sense stops neither a battery nor a sum: the one
      // before it counts for as long as it is not too old.
      expect(measured.currentValue((await measured.newestOf([14])).get(14), "socPercent")).toBe(50);
      expect((await measured.recentReadings([14], 120_000)).get(14)).toMatchObject({ socPercent: { value: 50 }, activePowerKw: { value: 5 } });
      expect((await measured.recentReadings([14], 35_000)).get(14)).not.toHaveProperty("socPercent");
      // What was under way for longer changes nothing of that.
      await store.writeBatch([{ meterId: 14, ts: at(-35), values: { socPercent: 51 }, rejected: { activePowerKw: ["none", null] } }]);
      expect(await known()).toEqual([{ socPercent: 51, activePowerKw: 5 }, { socPercent: [-30, "range", 3200] }]);
      await store.writeBatch([{ meterId: 14, ts: at(-20), values: { socPercent: 52 } }]);
      expect(await known()).toEqual([{ socPercent: 52, activePowerKw: 5 }, {}]);
      await store.deleteMeterData([14]);
    });

    it("summarises the quarters that are over, and gives the same energy before and after", async () => {
      const edges = [T, T + HOUR, T + 2 * HOUR, T + 3 * HOUR];
      const ask = () => taken(1, edges);
      expect(await store.progress()).toBeNull();
      // From before newest values were kept there are only samples.
      const seen = new Date(Date.now() - 3 * HOUR);
      await store.writeBatch([{ meterId: 13, ts: seen, values: { activePowerKw: 13 } }]);
      await store.forgetNewest([13]);
      await db.update(meters).set({ lastSeenAt: seen }).where(eq(meters.id, 13));
      expect(await upkeep(T + MIN)).toEqual({ from: null, to: T - 15 * MIN }); // there was nothing before
      expect((await measured.newestReadings([13])).get(13)?.activePowerKw.value).toBe(13);
      await store.writeBatch(minutes(1, T, 180));
      const before = await ask(); // from the samples
      // As if this ran while they came in: at 1:02, at 1:10 and later.
      expect((await upkeep(T + HOUR + 2 * MIN)).to).toBe(T + 45 * MIN);
      expect((await upkeep(T + HOUR + 10 * MIN)).to).toBe(T + HOUR);
      expect((await upkeep(T + 3 * HOUR + 3 * MIN)).to).toBe(T + 3 * HOUR);
      const rows = await summaries(1);
      expect(rows).toHaveLength(12);
      expect(rows[1]).toEqual({
        meterId: 1, start: T + 15 * MIN, minutes: 15, samples: 15,
        counters: { energyImportKwh: [[0, 1015], [840, 1029]] },
        stats: { activePowerKw: [60, 60, 60] },
      });
      const after = await ask();
      for (const e of [before, after]) {
        expect(e.slice(0, 2)).toEqual([{ kwh: 60, quality: "measured", restart: false }, { kwh: 60, quality: "measured", restart: false }]);
        expect(e[2]).toEqual({ kwh: 59, quality: "measured", restart: false }); // the last sample was at :59
      }
    });

    it("summarises again what comes late", async () => {
      // The gateway was away for an hour in the middle, and sends it afterwards.
      const all = minutes(2, T, 180);
      await store.writeBatch([...all.slice(0, 60), ...all.slice(120)]);
      await upkeep(T + 3 * HOUR + 4 * MIN);
      const day = [T, T + HOUR, T + 2 * HOUR, T + 3 * HOUR];
      const gap = await taken(2, day);
      expect(gap.map((e) => e.quality)).toEqual(["measured", "estimated", "measured"]);
      expect(gap[1].kwh).toBeCloseTo(60, 6); // known in sum, not in its course
      await store.writeBatch(all.slice(60, 120));
      expect(await summaries(2)).toHaveLength(8);
      await upkeep(T + 3 * HOUR + 5 * MIN);
      expect(await store.late(10)).toEqual([]);
      expect(await summaries(2)).toHaveLength(12);
      expect((await taken(2, day)).map((e) => e.quality)).toEqual(["measured", "measured", "measured"]);
    });

    it("keeps a note that came again while its quarter was being summarised", async () => {
      await store.writeBatch(minutes(3, T, 1));
      const [note] = await store.late(10);
      expect(note).toEqual({ meterId: 3, start: T, times: 1 });
      await store.writeBatch(minutes(3, T + 5 * MIN, 1));
      await store.settled([note]);
      expect(await store.late(10)).toEqual([{ meterId: 3, start: T, times: 2 }]);
      await upkeep(T + 3 * HOUR + 6 * MIN);
      expect((await summaries(3)).map((s) => s.samples)).toEqual([2]);
    });

    it("replaces the hours of the version before, except where samples are gone", async () => {
      const hour = (start: number, samples: number) => ({
        meterId: 4, start, minutes: 60, samples, counters: { energyImportKwh: [[0, 500], [3599, 560]] as Array<[number, number]> }, stats: {},
      });
      // Before the first run there were only hours. All samples of the second one are there still.
      await store.saveSummaries([hour(T - 3 * DAY, 60), hour(T - 3 * DAY + HOUR, 60), hour(T - 3 * DAY + 2 * HOUR, 60)]);
      const samples = minutes(4, T - 3 * DAY + 30 * MIN, 90, 530);
      await store.writeBatch(samples);
      await store.settled(await store.late(100));
      await store.saveProgress({ from: T, to: T + 3 * HOUR });
      expect((await upkeep(T + 3 * HOUR + 7 * MIN)).from).toBeNull();
      const rows = await store.summaries([4], T - 4 * DAY, T, {});
      expect(rows.map((r) => [(r.start - (T - 3 * DAY)) / MIN, r.minutes, r.samples])).toEqual([
        [0, 60, 60],
        [60, 15, 15],
        [75, 15, 15],
        [90, 15, 15],
        [105, 15, 15],
        [120, 60, 60],
      ]);
      // What comes for an hour of which the samples are gone changes nothing.
      await store.writeBatch(minutes(4, T - 3 * DAY + 2 * HOUR + 5 * MIN, 3));
      await upkeep(T + 3 * HOUR + 8 * MIN);
      expect(await store.summaries([4], T - 4 * DAY, T, {})).toHaveLength(6);
    });

    it("takes energy from the power of a device that has no counter, and says so", async () => {
      await store.writeBatch(
        Array.from({ length: 60 }, (_, i) => ({ meterId: 5, ts: new Date(T + i * MIN), values: { batteryPowerKw: i < 30 ? 20 : -40 } })),
      );
      await upkeep(T + 3 * HOUR + 9 * MIN);
      const [e] = (await measured.energyOf([{ id: 5, deviceType: "bess" }], [T, T + HOUR])).get(5)!;
      expect(e).toEqual({
        dischargedKwh: { kwh: 10, quality: "estimated", restart: false },
        chargedKwh: { kwh: 20, quality: "estimated", restart: false },
      });
      expect((await measured.energyOf([{ id: 5, deviceType: "weather" }], [T, T + HOUR])).size).toBe(0);
    });

    it("says what a device did in each time and in all of it", async () => {
      // Two hours at full data, one without any, one with half of it.
      const kw = (i: number) => (i >= 75 && i < 90 ? 120 : 60);
      let counter = 0;
      const all = Array.from({ length: 240 }, (_, i) => {
        counter += kw(i) / 60;
        return { meterId: 11, ts: new Date(T + i * MIN + 30_000), values: { activePowerKw: kw(i), powerFactor: i < 60 ? 0.9 : -0.8, energyImportKwh: counter } };
      });
      await store.writeBatch([...all.slice(0, 120), ...all.slice(210)]);
      await upkeep(T + 3 * HOUR + 9 * MIN);
      const edges = [0, 1, 2, 3, 4].map((h) => T + h * HOUR);
      const { times, total } = (await measured.periodsOf([meter(11), meter(12)], edges)).get(11)!;
      expect(times.map((t) => t.coverage)).toEqual([1, 1, 0, 0.5]);
      expect(times.map((t) => t.peak)).toEqual([{ kw: 60, at: T }, { kw: 120, at: T + 75 * MIN }, null, { kw: 60, at: T + 3.5 * HOUR }]);
      expect(times.map((t) => t.powerFactor)).toEqual([expect.closeTo(0.9, 6), expect.closeTo(0.8, 6), null, expect.closeTo(0.8, 6)]);
      // What passed while it was silent is known in sum, not when.
      expect(times.map((t) => t.energies.importKwh!.quality)).toEqual(["measured", "measured", "estimated", "estimated"]);
      expect(total.energies.importKwh!.kwh).toBeCloseTo(255 - 1, 0);
      expect(total.energies.importKwh!.quality).toBe("measured");
      expect(times.reduce((sum, t) => sum + t.energies.importKwh!.kwh!, 0)).toBeCloseTo(total.energies.importKwh!.kwh!, 6);
      expect(total).toMatchObject({ peak: { kw: 120, at: T + 75 * MIN }, coverage: 0.625 });
    });

    it("takes the highest demand from the device itself, if it reports one", async () => {
      await store.writeBatch(Array.from({ length: 30 }, (_, i) => ({ meterId: 13, ts: new Date(T + i * MIN), values: { activePowerKw: 50, demandKw: i === 20 ? 77 : 40 } })));
      await upkeep(T + 3 * HOUR + 9 * MIN);
      const { total } = (await measured.periodsOf([meter(13)], [T, T + HOUR])).get(13)!;
      expect(total.peak).toEqual({ kw: 77, at: T + 15 * MIN });
      // Without a counter the energy comes from the power.
      expect(total.energies.importKwh).toEqual({ kwh: 25, quality: "estimated", restart: false });
      // Nothing is known about one that has never reported.
      const never = (await measured.periodsOf([meter(14)], [T, T + HOUR])).get(14)!;
      expect(never).toEqual({ times: [never.total], total: { energies: {}, peak: null, powerFactor: null, coverage: 0 } });
    });

    it("reads long times in pieces, with the same result", async () => {
      // 400 days with one reading an hour.
      const from = T - 400 * DAY;
      await store.saveSummaries(
        Array.from({ length: 400 * 24 }, (_, i) => ({
          meterId: 12, start: from + i * HOUR, minutes: 15, samples: 1,
          counters: { energyImportKwh: [[0, i * 2]] as Array<[number, number]> }, stats: { activePowerKw: [2, 2, 2] as [number, number, number] },
        })),
      );
      const edges = Array.from({ length: 401 }, (_, i) => from + i * DAY);
      const others = Array.from({ length: 9 }, (_, i) => meter(100 + i)); // they make the pieces shorter
      const { times, total } = (await measured.periodsOf([meter(12), ...others], edges)).get(12)!;
      expect(times).toHaveLength(400);
      expect(times.every((t) => t.energies.importKwh!.quality === "measured" && t.coverage === 1)).toBe(true);
      expect(times.slice(0, 399).every((t) => t.energies.importKwh!.kwh === 48)).toBe(true);
      expect(total.energies.importKwh!.kwh).toBeCloseTo((400 * 24 - 1) * 2, 6);
      expect(total.peak!.kw).toBe(2);
    });

    it("counts the energy of the day up to the newest value", async () => {
      const now = Date.now();
      const since = now - 3 * HOUR;
      await store.writeBatch(
        Array.from({ length: 200 }, (_, i) => ({ meterId: 6, ts: new Date(now - 10_000 - (199 - i) * MIN), values: { energyTotalKwh: i === 150 ? 0 : 7000 + i / 2 } })),
      );
      const device = { id: 6, deviceType: "inverter", since };
      const first = (await measured.energySince([device])).get(6)!;
      expect(Object.keys(first)).toEqual(["producedKwh"]);
      expect(first.producedKwh).toBeCloseTo(90, 0);
      await store.writeBatch([{ meterId: 6, ts: new Date(now - 5_000), values: { energyTotalKwh: 7110 } }]);
      expect((await measured.energySince([device])).get(6)!.producedKwh!).toBeCloseTo(first.producedKwh! + 10.5, 1);
      // Read wrong just now: the next one will tell. Until then, what is certain.
      await store.writeBatch([{ meterId: 6, ts: new Date(now - 1_000), values: { energyTotalKwh: 0 } }]);
      expect((await measured.energySince([device])).get(6)!.producedKwh!).toBeCloseTo(first.producedKwh!, 1);
    });

    it("gives the course of a metric from samples, and from quarters", async () => {
      const kw = (i: number) => (i % 2 === 0 ? 10 : 20);
      await store.writeBatch(
        Array.from({ length: 60 }, (_, i) => ({ meterId: 8, ts: new Date(T + i * MIN), values: { activePowerKw: kw(i), socPercent: i, energyImportKwh: i } })),
      );
      await upkeep(T + 3 * HOUR + 10 * MIN);
      const fine = await measured.seriesOf(8, ["activePowerKw", "socPercent", "energyImportKwh"], T, T + HOUR, 300);
      expect(fine).toHaveLength(12);
      expect(fine[1]).toEqual({
        start: T + 5 * MIN, samples: 5, estimated: false,
        values: { activePowerKw: [16, 10, 20], socPercent: [7, 5, 9], energyImportKwh: [9, 5, 9] },
      });
      const half = await measured.seriesOf(8, ["activePowerKw", "missing"], T, T + HOUR, 1800);
      expect(half.map((p) => [p.start - T, p.values.activePowerKw, p.values.missing, p.samples])).toEqual([
        [0, [expect.closeTo(15, 6), 10, 20], null, 30],
        [30 * MIN, [expect.closeTo(15, 6), 10, 20], null, 30],
      ]);
      await expect(measured.seriesOf(8, ["x'); drop table telemetry; --"], T, T + HOUR, 300)).rejects.toThrow(/invalid metric key/);
    });

    it("adds up the power of devices that do not report at the same moment", async () => {
      // By quarters: each device's average, whenever it reported within them.
      const quarters = await measured.powerTogether([1, 8], "activePowerKw", T, T + HOUR, 900);
      expect([...quarters.keys()].sort((a, b) => a - b)).toEqual([0, 1, 2, 3].map((n) => T + n * 15 * MIN));
      expect(quarters.get(T)).toBeCloseTo(60 + 220 / 15, 6);
      const hours = await measured.powerTogether([1, 8], "activePowerKw", T, T + 2 * HOUR, 3600);
      expect(hours.get(T)).toBeCloseTo(75, 6);
      expect(hours.get(T + HOUR)).toBeCloseTo(60, 6); // only the first one goes on

      // By minutes: one reports every two minutes, the other every three, and
      // after six minutes falls silent. Nothing dips in between.
      const now = Math.floor(Date.now() / MIN) * MIN;
      const from = now - 20 * MIN;
      await store.writeBatch([
        ...Array.from({ length: 10 }, (_, i) => ({ meterId: 9, ts: new Date(from + i * 2 * MIN + 5_000), values: { activePowerKw: 10 } })),
        ...[0, 3, 6].map((m) => ({ meterId: 10, ts: new Date(from + m * MIN + 20_000), values: { activePowerKw: 100 } })),
      ]);
      const minute = await measured.powerTogether([9, 10], "activePowerKw", from, now, 60);
      const course = Array.from({ length: 20 }, (_, i) => minute.get(from + i * MIN));
      expect(course.slice(0, 11)).toEqual(Array(11).fill(110)); // it counts for five minutes more
      expect(course.slice(11)).toEqual(Array(9).fill(10));
      expect((await measured.powerTogether([], "activePowerKw", from, now, 60)).size).toBe(0);
    });

    it("deletes samples when they are old enough, each organisation's in its own time", async () => {
      const day = [T, T + HOUR];
      const ask = async () => [...(await measured.energyOf([meter(1), meter(8)], day))].map(([id, [e]]) => [id, e.importKwh!.kwh]);
      const before = await ask();
      const count = (id: number) => store.sampleCount([id], new Date(T - 4 * DAY));
      expect(await count(8)).toBe(60);
      await upkeep(T + 8 * DAY);
      expect(await count(8)).toBe(0); // keeps five days
      expect(await count(1)).toBe(180);
      expect(await ask()).toEqual(before);
      // A sample that comes after the others are gone does not take their place.
      await store.writeBatch([{ meterId: 8, ts: new Date(T + 7 * MIN), values: { energyImportKwh: 7 } }]);
      await upkeep(T + 8 * DAY + 2 * HOUR);
      expect(await ask()).toEqual(before);
      // The course of that hour is known by quarters only now.
      const course = await measured.seriesOf(8, ["activePowerKw"], T, T + 20 * MIN, 300);
      expect(course.map((p) => p.estimated)).toContain(true);
      await upkeep(T + 120 * DAY);
      expect(await count(1)).toBe(0);
      expect(await ask()).toEqual(before);
    });

    it("exports everything there is of a device, and deletes it, and nothing else", async () => {
      await store.writeBatch(minutes(1, Date.now() - HOUR, 30, 9000));
      const read = async (pages: AsyncIterable<Record<string, unknown>[]>) => {
        const rows = [];
        for await (const page of pages) rows.push(...page);
        return rows;
      };
      const span = [new Date(T - DAY), new Date(Date.now())] as const;
      const raw = await read(store.exportRaw([1, 2], ...span, 7));
      expect(raw.filter((r) => r.meterId === 1)).toHaveLength(30);
      expect(raw[0]).toMatchObject({ meterId: 1, activePowerKw: 60, valuesJson: { activePowerKw: 60 } });
      const stored = await read(store.exportSummaries([1, 2], ...span, 5));
      expect(stored.filter((r) => r.meterId === 1)).toHaveLength(12);
      expect(stored[0]).toMatchObject({ meterId: 1, minutes: 15, samples: 15, stats: { activePowerKw: [60, 60, 60] } });

      const others = (await store.summaries([2], T, T + DAY, {})).length;
      const deleted = await store.deleteMeterData([1]);
      expect(deleted.raw).toBe(30);
      expect(deleted.rollups).toBeGreaterThanOrEqual(12); // TimescaleDB may have filled the aggregates of before
      expect(await store.newest([1])).toEqual(new Map());
      expect(await store.summaries([1], T - 5 * DAY, T + 200 * DAY, {})).toEqual([]);
      expect(await store.oldestSample([1])).toEqual(new Map());
      expect(await store.summaries([2], T, T + DAY, {})).toHaveLength(others);
      expect(others).toBe(12);
    });

    it.skipIf(kind === "mysql")("gives its connection back when the caller stops reading early", async () => {
      // There are ten of them. One left behind by every export that was broken
      // off would bring everything to a stop here.
      for (let i = 0; i < 12; i++) for await (const page of store.exportRaw([2], new Date(T - DAY), new Date(T + DAY), 7)) { expect(page).toHaveLength(7); break; }
      expect((await store.newest([2])).size).toBe(1);
    });

    it.skipIf(kind === "mysql")("deletes from compressed chunks as well", async () => {
      // Everything older than a week is compressed: most of what there is.
      await store.writeBatch([...minutes(12, T, 20), ...minutes(13, T, 20)]);
      const compressed = async () =>
        Number((await timescale!.client.query("select count(*) as n from timescaledb_information.chunks where hypertable_name = 'telemetry' and is_compressed")).rows[0].n);
      await timescale!.client.query("select compress_chunk(c, true) from show_chunks('telemetry') c");
      expect(await compressed()).toBeGreaterThan(0);
      expect((await store.deleteMeterData([12])).raw).toBe(20);
      expect(await Promise.all([12, 13].map((id) => store.sampleCount([id], new Date(0))))).toEqual([0, 20]);
    });

    it("can tell whether anything can be written", async () => {
      const before = await store.sampleCount([0], new Date(0));
      await store.probe();
      expect(await store.sampleCount([0], new Date(0))).toBe(before);
      if (kind === "mysql") {
        expect(await db.select().from(telemetrySummaries).where(eq(telemetrySummaries.meterId, 0))).toEqual([]);
        expect(await db.select().from(deviceValues).where(eq(deviceValues.meterId, 0))).toEqual([]);
      }
    });
  });
}
