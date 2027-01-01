// What another system reads over the REST API, from the samples that came in to
// the answer, with a key of each organisation.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Meter } from "@db/schema";
import { createTestDatabase, MYSQL_TEST_URL } from "./helpers/database";
import { addGateway, addMeter, addSite } from "./helpers/plant";
import { addApiKey, addOrg } from "./helpers/tenants";

const MIN = 60_000;
const HOUR = 60 * MIN;
/** The beginning of an hour that is over, yesterday. */
const T = Math.floor(Date.now() / HOUR) * HOUR - 24 * HOUR;
const iso = (ms: number) => new Date(ms).toISOString();

describe.skipIf(!MYSQL_TEST_URL)("measurements over the REST API", () => {
  let drop: () => Promise<void>;
  let meter: Meter;
  let battery: Meter;
  let ours: string;
  let theirs: string;
  let upkeep: (typeof import("../api/telemetry/upkeep"))["upkeep"];
  let restV1: (typeof import("../api/rest/v1"))["restV1"];

  beforeAll(async () => {
    vi.stubEnv("TELEMETRY_STORE", "mysql");
    ({ drop } = await createTestDatabase("rest_measured"));
    const db = (await import("../api/queries/connection")).getDb();
    ({ upkeep } = await import("../api/telemetry/upkeep"));
    ({ restV1 } = await import("../api/rest/v1"));
    const org = await addOrg(db, "A");
    const gateway = await addGateway(db, "json", await addSite(db, "UTC", org), org);
    meter = await addMeter(db, gateway, "PEM3000", { name: "Main" });
    battery = await addMeter(db, gateway, "BAT", { name: "Battery", deviceType: "bess" });
    ours = await addApiKey(db, org, ["read", "telemetry:read"]);
    theirs = await addApiKey(db, await addOrg(db, "B"), ["read", "telemetry:read"]);

    await upkeep(T); // the platform has been running for a while
    // Two hours, a sample a minute: 60 kW from the grid, so 1 kWh a minute. Once
    // the meter says something else, and for twenty minutes it says nothing.
    const store = (await import("../api/telemetry")).getTelemetryStore();
    const samples = Array.from({ length: 121 }, (_, i) => i)
      .filter((i) => i < 70 || i >= 90)
      .map((i) => ({
        meterId: meter.id,
        ts: new Date(T + i * MIN),
        // Every metric does not come every time.
        values: { activePowerKw: 60, energyImportKwh: i === 30 ? 0 : 5000 + i, ...(i === 0 ? { frequencyHz: 50.01 } : {}) },
      }));
    await store.writeBatch(samples);
    await store.writeBatch(Array.from({ length: 121 }, (_, i) => ({ meterId: battery.id, ts: new Date(T + i * MIN), values: { batteryPowerKw: i < 60 ? 30 : -30, socPercent: 50 } })));
  });
  afterAll(async () => {
    await drop();
    vi.unstubAllEnvs();
  });

  const ask = async (path: string, key = ours) => {
    const res = await restV1.request(path, { headers: { authorization: `Bearer ${key}` } });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> & { buckets: Array<Record<string, unknown>> } };
  };
  const twoHours = `from=${iso(T)}&to=${iso(T + 2 * HOUR)}`;

  it("gives the newest value of every metric, with its own time", async () => {
    const { status, body } = await ask(`/devices/${meter.id}/latest`);
    expect(status).toBe(200);
    expect(body).toMatchObject({
      ts: iso(T + 2 * HOUR),
      values: { activePowerKw: 60, energyImportKwh: 5120, frequencyHz: 50.01 },
      times: { activePowerKw: iso(T + 2 * HOUR), frequencyHz: iso(T) },
    });
  });

  it("gives the same energy before the quarters are summarised and after", async () => {
    const hours = `/devices/${meter.id}/energy?${twoHours}&bucketMin=60`;
    const quarters = `/devices/${meter.id}/energy?${twoHours}&bucketMin=15`;
    const before = [await ask(hours), await ask(quarters)];
    await upkeep(T + 24 * HOUR);
    const after = [await ask(hours), await ask(quarters)];
    expect(after).toEqual(before);

    const [byHour, byQuarter] = after.map((a) => a.body.buckets);
    // The wrong reading is no energy. What passed while nobody looked is known in
    // sum, of the whole hour, but not of its quarters.
    expect(byHour.map((b) => [b.ts, b.importKwh, b.avgPowerKw, b.quality])).toEqual([
      [iso(T), 60, 60, "measured"],
      [iso(T + HOUR), 60, 60, "measured"],
    ]);
    expect(byHour[0]).toMatchObject({ exportKwh: null, producedKwh: null, chargedKwh: null, dischargedKwh: null });
    expect(byQuarter.map((b) => b.importKwh)).toEqual(Array(8).fill(15));
    expect(byQuarter.map((b) => b.quality)).toEqual(["measured", "measured", "measured", "measured", "estimated", "estimated", "measured", "measured"]);
    // Nobody has measured the power of the quarter without a single sample.
    expect(byQuarter.map((b) => b.avgPowerKw)).toEqual([60, 60, 60, 60, 60, null, 60, 60]);
  });

  it("takes the energy of a battery without counters from its power, and says so", async () => {
    const { body } = await ask(`/devices/${battery.id}/energy?${twoHours}`);
    expect(body.buckets.map((b) => [b.dischargedKwh, b.chargedKwh, b.importKwh, b.quality])).toEqual([
      [30, 0, null, "estimated"],
      [0, 30, null, "estimated"],
    ]);
  });

  it("gives the course of metrics, and nothing where there was nothing", async () => {
    const { body } = await ask(`/devices/${meter.id}/telemetry?${twoHours}&keys=activePowerKw,socPercent&bucketMin=10`);
    expect(body.buckets).toHaveLength(12);
    expect(body.buckets.map((b) => b.samples)).toEqual([10, 10, 10, 10, 10, 10, 10, 0, 0, 10, 10, 10]);
    expect(body.buckets[7]).toEqual({ ts: iso(T + 70 * MIN), values: { activePowerKw: null, socPercent: null }, samples: 0 });
    expect(body.buckets[0]).toEqual({ ts: iso(T), values: { activePowerKw: 60, socPercent: null }, samples: 10 });
  });

  it("gives nothing to another organisation", async () => {
    for (const what of ["latest", `energy?${twoHours}`, `telemetry?${twoHours}&keys=activePowerKw`]) {
      expect((await ask(`/devices/${meter.id}/${what}`, theirs)).status, what).toBe(404);
    }
  });
});
