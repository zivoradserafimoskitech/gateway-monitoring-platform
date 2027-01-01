// Who is told what when something stops reporting, and how the work is handed
// over when a replica stops — with a real database.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq, inArray, sql } from "drizzle-orm";
import { alarms, gateways, meters } from "@db/schema";
import type { Gateway, Meter } from "@db/schema";
import { createTestDatabase, MYSQL_TEST_URL } from "./helpers/database";
import { addGateway, addMeter } from "./helpers/plant";

const SECOND = 1000;
const HOUR = 3_600_000;

describe.skipIf(!MYSQL_TEST_URL)("with a database", () => {
  let drop: () => Promise<void>;
  let db: ReturnType<typeof import("../api/queries/connection").getDb>;
  let offlineSweep: typeof import("../api/alarms/offline").offlineSweep;
  let leader: typeof import("../api/lib/leader");

  beforeAll(async () => {
    ({ drop } = await createTestDatabase("liveness"));
    db = (await import("../api/queries/connection")).getDb();
    ({ offlineSweep } = await import("../api/alarms/offline"));
    leader = await import("../api/lib/leader");
  }, 60_000);
  afterAll(() => drop?.());

  describe("something stops reporting", () => {
    let t0: number;
    let gateway: Gateway;
    let quick: Meter;
    let other: Meter;
    let direct: Meter;

    const listening = (since: number | null = t0 - HOUR) => ({ json: since, transparent: since, tcp: since });
    const seen = async (at: number, ...rows: Array<Gateway | Meter>) => {
      const set = { status: "online" as const, lastSeenAt: new Date(at) };
      await db.update(gateways).set(set).where(inArray(gateways.id, rows.filter((r) => "uid" in r).map((r) => r.id)));
      await db.update(meters).set(set).where(inArray(meters.id, rows.filter((r) => !("uid" in r)).map((r) => r.id)));
    };
    const sweep = async (at: number, since?: number | null) => {
      vi.setSystemTime(at);
      await offlineSweep(listening(since), at);
    };
    const told = async () =>
      (await db.select().from(alarms).orderBy(alarms.id)).map((a) => `${a.metric} ${a.meterId ?? a.gatewayId} ${a.status}`);
    const statuses = async () =>
      Object.fromEntries((await db.select().from(meters)).map((m) => [m.id, m.status]));

    beforeEach(async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      t0 = Math.floor(Date.now() / 1000) * 1000;
      for (const table of [alarms, meters, gateways]) await db.delete(table);
      gateway = await addGateway(db, "json");
      quick = await addMeter(db, gateway, "M", { pollIntervalSec: 60 });
      other = await addMeter(db, gateway, "M", { pollIntervalSec: 60 });
      direct = await addMeter(db, await addGateway(db, "tcp"), "M", { pollIntervalSec: 60, host: "10.0.0.5" });
      await seen(t0, gateway, quick, other, direct);
      return () => void vi.useRealTimers();
    });

    it("tells about the gateway once, and not about every device behind it", async () => {
      await sweep(t0 + 100 * SECOND);
      expect(await told()).toEqual([]);
      await seen(t0 + 100 * SECOND, direct);
      await sweep(t0 + 160 * SECOND);
      expect(await told()).toEqual([`gatewayOffline ${gateway.id} active`]);
      expect(await statuses()).toEqual({ [quick.id]: "offline", [other.id]: "offline", [direct.id]: "online" });
      await seen(t0 + 180 * SECOND, direct);
      await sweep(t0 + 200 * SECOND);
      expect(await told()).toEqual([`gatewayOffline ${gateway.id} active`]);
      const [alarm] = await db.select().from(alarms);
      expect(alarm.message).toContain("and its 2 devices with it");
    });

    it("tells about the device that does not come back with its gateway", async () => {
      await sweep(t0 + 200 * SECOND);
      const back = t0 + 600 * SECOND;
      await seen(back, gateway, quick, direct);
      await sweep(back);
      expect((await told()).filter((a) => a.endsWith("active"))).toEqual([]);
      // The other one still has its usual time to report.
      await seen(back + 120 * SECOND, gateway, quick, direct);
      await sweep(back + 120 * SECOND);
      expect((await told()).filter((a) => a.endsWith("active"))).toEqual([]);
      await seen(back + 180 * SECOND, gateway, quick, direct);
      await sweep(back + 180 * SECOND);
      expect((await told()).filter((a) => a.endsWith("active"))).toEqual([`meterOffline ${other.id} active`]);
      await seen(back + 240 * SECOND, gateway, quick, other, direct);
      await sweep(back + 240 * SECOND);
      expect((await told()).filter((a) => a.endsWith("active"))).toEqual([]);
    });

    it("tells about one device whose gateway goes on without it, once per silence", async () => {
      for (const s of [60, 120, 180]) await seen(t0 + s * SECOND, gateway, quick, direct);
      await sweep(t0 + 200 * SECOND);
      expect(await told()).toEqual([`meterOffline ${other.id} active`]);
      // Somebody deals with it and closes the alarm; it stays closed.
      await db.update(alarms).set({ status: "resolved", resolvedAt: new Date() });
      await seen(t0 + 400 * SECOND, gateway, quick, direct);
      await sweep(t0 + 400 * SECOND);
      expect(await told()).toEqual([`meterOffline ${other.id} resolved`]);
      // It reports, and stops again.
      await seen(t0 + 500 * SECOND, gateway, quick, direct, other);
      await sweep(t0 + 500 * SECOND);
      await seen(t0 + 800 * SECOND, gateway, quick, direct);
      await sweep(t0 + 800 * SECOND);
      expect(await told()).toEqual([`meterOffline ${other.id} resolved`, `meterOffline ${other.id} active`]);
    });

    it("does not blame a gateway whose other devices report seldom", async () => {
      await db.update(meters).set({ pollIntervalSec: 3600 }).where(eq(meters.id, other.id));
      // The quick one dies alone. Nothing at all is heard, so it looks like the
      // gateway; the hourly device then shows that it is not.
      await seen(t0 + 200 * SECOND, direct);
      await sweep(t0 + 200 * SECOND);
      expect(await told()).toEqual([`gatewayOffline ${gateway.id} active`]);
      await seen(t0 + HOUR, gateway, other, direct);
      await sweep(t0 + HOUR);
      await seen(t0 + 2 * HOUR, gateway, other, direct);
      await sweep(t0 + 2 * HOUR);
      expect(await told()).toEqual([`gatewayOffline ${gateway.id} resolved`, `meterOffline ${quick.id} active`]);
      // From now on the gateway is not expected before the hour is over.
      await seen(t0 + 2 * HOUR + 600 * SECOND, direct);
      await sweep(t0 + 2 * HOUR + 600 * SECOND);
      expect((await told()).filter((a) => a.endsWith("active"))).toEqual([`meterOffline ${quick.id} active`]);
    });

    it("does not count the time in which the platform itself was away", async () => {
      const restart = t0 + 900 * SECOND;
      await sweep(restart + 30 * SECOND, restart);
      expect(await told()).toEqual([]);
      expect(await statuses()).toEqual({ [quick.id]: "online", [other.id]: "online", [direct.id]: "online" });
      // No broker: nothing can be said about what is behind it.
      vi.setSystemTime(restart + HOUR);
      await offlineSweep({ json: null, transparent: null, tcp: restart }, restart + HOUR);
      expect(await told()).toEqual([`meterOffline ${direct.id} active`]);
      expect(await statuses()).toEqual({ [quick.id]: "online", [other.id]: "online", [direct.id]: "offline" });
    });
  });

  describe("who has reported", () => {
    it("is written with the time it was heard, for each device at most once a minute, and never backwards", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const t0 = Math.floor(Date.now() / 1000) * 1000;
      vi.setSystemTime(t0);
      const { markMeterSeen, markGatewaySeen, writeSeen } = await import("../api/ingest/liveness");
      const gateway = await addGateway(db, "json");
      const [a, b, c] = [await addMeter(db, gateway, "M"), await addMeter(db, gateway, "M"), await addMeter(db, gateway, "M")];
      const heard = async (at: number) => {
        vi.setSystemTime(at);
        await writeSeen();
        return Promise.all([a, b, c].map(async ({ id }) => {
          const [m] = await db.select().from(meters).where(eq(meters.id, id));
          return m.lastSeenAt && [m.status, (m.lastSeenAt.getTime() - t0) / SECOND];
        }));
      };
      markMeterSeen(a.id, t0);
      markGatewaySeen(gateway.id, t0);
      expect(await heard(t0 + 4 * SECOND)).toEqual([["online", 0], null, null]);
      expect((await db.select().from(gateways).where(eq(gateways.id, gateway.id)))[0]).toMatchObject({ status: "online", lastSeenAt: new Date(t0) });
      markMeterSeen(a.id, t0 + 10 * SECOND);
      markMeterSeen(b.id, t0 + 10 * SECOND);
      expect(await heard(t0 + 20 * SECOND)).toEqual([["online", 0], ["online", 10], null]);
      // It reported once more and no more: that is not forgotten.
      expect(await heard(t0 + 70 * SECOND)).toEqual([["online", 10], ["online", 10], null]);
      // The database was away for ten minutes, and the other replica has heard b.
      markMeterSeen(b.id, t0 + 80 * SECOND);
      markMeterSeen(c.id, t0 + 80 * SECOND);
      await db.update(meters).set({ status: "offline", lastSeenAt: new Date(t0 + 300 * SECOND) }).where(eq(meters.id, b.id));
      await db.update(meters).set({ status: "offline" }).where(eq(meters.id, c.id));
      expect(await heard(t0 + 680 * SECOND)).toEqual([["online", 10], ["offline", 300], ["offline", 80]]);
      vi.useRealTimers();
    });
  });

  describe("leases", () => {
    const holders = async () => ((await db.execute(sql`SELECT name, holder FROM leader_leases ORDER BY name`)) as unknown as [Array<{ name: string; holder: string }>])[0];

    it("go by the database's clock, not by the replica's", async () => {
      vi.useFakeTimers({ toFake: ["Date"], now: Date.now() - HOUR });
      try {
        expect(await leader.acquireLease("a")).toBe("here");
      } finally {
        vi.useRealTimers();
      }
      const [rows] = (await db.execute(sql`SELECT TIMESTAMPDIFF(SECOND, CURRENT_TIMESTAMP, expires_at) AS rest FROM leader_leases WHERE name = 'a'`)) as unknown as [Array<{ rest: number }>];
      expect(Number(rows[0].rest)).toBeGreaterThan(80);
      expect(Number(rows[0].rest)).toBeLessThanOrEqual(90);
    });

    it("are free as soon as the process that held them stops, and are not taken again by it", async () => {
      await db.execute(sql`INSERT INTO leader_leases (name, holder, expires_at) VALUES ('other', 'somebody-else', TIMESTAMPADD(SECOND, 60, CURRENT_TIMESTAMP))`);
      expect(await leader.acquireLease("b")).toBe("here");
      await leader.standDown();
      expect(await holders()).toEqual([{ name: "other", holder: "somebody-else" }]);
      expect(await leader.acquireLease("b")).toBe("elsewhere");
      expect(await holders()).toHaveLength(1);
    });
  });
});
