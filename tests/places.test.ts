// Which meter is the one at the grid connection, and what may be added up.
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { gateways, gridLimits, meters, sites } from "@db/schema";
import { MYSQL_TEST_URL, createTestDatabase } from "./helpers/database";

describe.skipIf(!MYSQL_TEST_URL)("the places of devices", () => {
  let mysql: Awaited<ReturnType<typeof createTestDatabase>>;
  let db: ReturnType<(typeof import("../api/queries/connection"))["getDb"]>;
  let places: typeof import("../api/sites/places");

  beforeAll(async () => {
    mysql = await createTestDatabase("places");
    db = (await import("../api/queries/connection")).getDb();
    places = await import("../api/sites/places");
    await db.insert(sites).values([1, 2, 3, 4].map((id) => ({ id, name: `Site ${id}`, orgId: 1 })));
    await db.insert(gateways).values([
      { id: 1, uid: "gw-1", name: "Hall", model: "G30", transport: "json", topicPrefix: "x", orgId: 1, siteId: 1 },
      { id: 2, uid: "gw-2", name: "Shed", model: "G30", transport: "json", topicPrefix: "x", orgId: 1 },
    ]);
  });
  afterAll(() => mysql.drop());

  let address = 0;
  const device = async (id: number, deviceType: "meter" | "inverter" | "bess", over: { siteId?: number; gatewayId?: number; partOfId?: number } = {}) => {
    await db.insert(meters).values({ id, gatewayId: 1, modbusAddress: ++address, name: `D${id}`, model: "X", deviceType, orgId: 1, ...over });
  };
  const at = async (id: number) => (await places.placesOf(places.atSite(id)))[0];

  it("puts a device where it says itself, otherwise where its gateway is, otherwise with its gateway", async () => {
    await device(1, "meter"); // at site 1, through the gateway
    await device(2, "meter", { siteId: 2 });
    await device(3, "inverter", { gatewayId: 2 });
    const all = await places.placesOf(undefined);
    expect(all.map((p) => [p.name, p.site?.id ?? null, p.devices.map((d) => d.id)])).toEqual([
      ["Site 1", 1, [1]],
      ["Site 2", 2, [2]],
      ["Shed", null, [3]],
    ]);
    expect((await at(2)).devices.map((d) => d.id)).toEqual([2]);
    expect(await places.placesOf(places.atSite(4))).toEqual([]);
  });

  it("takes the only meter as the one at the grid, and none of two until somebody says which", async () => {
    expect((await at(1)).grid?.id).toBe(1);
    await device(11, "meter");
    expect((await at(1)).grid).toBeNull();
    // the limit of the connection is kept with a meter: that is the one
    await db.insert(gridLimits).values({ siteId: 1, orgId: 1, pccMeterId: 11, maxImportKw: 100 });
    expect((await at(1)).grid?.id).toBe(11);
    // what is chosen for the site itself comes before that
    await db.update(sites).set({ gridMeterId: 1 }).where(eq(sites.id, 1));
    expect((await at(1)).grid?.id).toBe(1);
  });

  it("does not count parts of a device beside it, nor take one for the grid meter", async () => {
    await device(20, "bess", { siteId: 3 });
    await device(21, "bess", { siteId: 3, partOfId: 20 });
    await device(22, "bess", { siteId: 3, partOfId: 20 });
    await device(23, "inverter", { siteId: 3 });
    await device(24, "meter", { siteId: 3, partOfId: 23 }); // it measures the inverter
    const site = await at(3);
    expect(site.batteries.map((d) => d.id)).toEqual([20]);
    expect(site.inverters.map((d) => d.id)).toEqual([23]);
    expect(site.grid).toBeNull();
    expect(site.devices).toHaveLength(5);
    await device(25, "meter", { siteId: 3 });
    expect((await at(3)).grid?.id).toBe(25);
  });
});
