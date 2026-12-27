// Where the platform connects to when somebody types in the address of a device.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { meters } from "@db/schema";
import type { User } from "@db/schema";
import { createTestDatabase, MYSQL_TEST_URL } from "./helpers/database";
import { addGateway, addMeter, addProfile } from "./helpers/plant";
import { serveTcp, SimDevice } from "./helpers/sim-device";
import { addOrg, addUser, as } from "./helpers/tenants";

const names = vi.hoisted(() => new Map<string, string[]>());
vi.mock("node:dns/promises", () => ({
  default: {
    lookup: async (name: string) => {
      const found = names.get(name);
      if (!found) throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${name}`), { code: "ENOTFOUND" });
      return found.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));
    },
  },
}));

// The application reads the address of its database when it is first imported.
let drop: (() => Promise<void>) | undefined;
beforeAll(async () => {
  if (MYSQL_TEST_URL) ({ drop } = await createTestDatabase("host"));
}, 60_000);
afterAll(() => drop?.());

describe("the address of a device", () => {
  let host: typeof import("../api/lib/device-host");
  beforeAll(async () => {
    host = await import("../api/lib/device-host");
  });
  beforeEach(() => void vi.stubEnv("NODE_ENV", "production"));
  afterEach(() => vi.unstubAllEnvs());
  const refused = (ip: string) => !host.deviceNetworks()(ip);

  it("is not the platform's own machine, nor the cloud's metadata, nor no address at all", () => {
    for (const ip of ["127.0.0.1", "127.9.9.9", "::1", "::ffff:127.0.0.1", "0.0.0.0", "169.254.169.254", "fe80::1", "224.0.0.1", "255.255.255.255"]) {
      expect([ip, refused(ip)]).toEqual([ip, true]);
    }
    for (const ip of ["10.1.2.3", "192.168.1.20", "172.17.0.4", "100.64.3.2", "203.0.113.7", "2001:db8::5"]) {
      expect([ip, refused(ip)]).toEqual([ip, false]);
    }
  });

  it("can be ruled out, or allowed all the same, by the settings", () => {
    vi.stubEnv("MODBUS_TCP_DENY", "10.20.0.0/16, 192.0.2.1");
    vi.stubEnv("MODBUS_TCP_ALLOW", "127.0.0.0/8,10.20.30.0/24");
    expect(["10.20.1.1", "192.0.2.1", "10.21.0.1", "127.0.0.1", "10.20.30.4"].map(refused)).toEqual([true, true, false, false, false]);
    for (const wrong of ["own network", "10.0.0.0/33", "10.0.0.0/x", "10.0.0.0/8/8", "10.0.0"]) {
      vi.stubEnv("MODBUS_TCP_DENY", wrong);
      expect(() => host.deviceNetworks()).toThrow(`MODBUS_TCP_DENY: "${wrong}" is not a network`);
    }
  });

  it("is on this machine only while developing", () => {
    vi.stubEnv("NODE_ENV", "development");
    expect(["127.0.0.1", "169.254.169.254"].map(refused)).toEqual([false, true]);
  });

  it("is taken from its name every time, and may be one of several", async () => {
    names.set("device.test", ["127.0.0.1", "2001:db8::7", "10.0.0.9"]);
    expect(await host.deviceAddress("device.test")).toBe("2001:db8::7");
    names.set("device.test", ["127.0.0.1"]);
    await expect(host.deviceAddress("device.test")).rejects.toThrow("device.test cannot be the address of a device");
    await expect(host.deviceAddress("169.254.169.254")).rejects.toBeInstanceOf(host.DeviceHostError);
    await expect(host.deviceAddress("nowhere.test")).rejects.toThrow("ENOTFOUND");
  });
});

describe.skipIf(!MYSQL_TEST_URL)("a device with a network address", () => {
  let db: ReturnType<(typeof import("../api/queries/connection"))["getDb"]>;
  let modbus: typeof import("../api/lib/modbus-tcp");
  let a: { org: number; engineer: User };
  let b: { org: number; engineer: User };

  beforeAll(async () => {
    db = (await import("../api/queries/connection")).getDb();
    modbus = await import("../api/lib/modbus-tcp");
    await addProfile(db, "inv");
    const side = async () => {
      const org = await addOrg(db);
      return { org, engineer: await addUser(db, org, "engineer") };
    };
    [a, b] = [await side(), await side()];
  });
  beforeEach(async () => {
    names.clear();
    await db.delete(meters);
  });

  const read = (host: string, port: number) => modbus.withModbus({ host, port, unitId: 1 }, async (unit) => (await unit.read(3, 0, 1)).readUInt16BE(0));

  it("is not registered where no device can be", async () => {
    const own = await as(a.engineer);
    const at = (host: string) => ({ name: "x", model: "inv", host });
    names.set("sneaky.test", ["169.254.169.254"]);
    for (const host of ["169.254.169.254", "0.0.0.0", "sneaky.test"]) {
      await expect(own.meters.create(at(host))).rejects.toThrow(`${host} cannot be the address of a device`);
      await expect(own.meters.testConnection({ model: "inv", host })).rejects.toThrow(`${host} cannot be the address of a device`);
    }
    for (const host of ["2130706433", "1.2.3", "300.1.1.1", "a_b", "10.0.0.5:502"]) {
      await expect(own.meters.create(at(host))).rejects.toThrow("Host must be an IPv4 address or a valid DNS hostname");
    }
    // One that is not in the DNS yet may come later.
    const device = await own.meters.create(at("Later.Plant.test"));
    expect(device.host).toBe("later.plant.test");
    await expect(own.meters.update({ id: device.id, host: "169.254.0.1" })).rejects.toThrow("cannot be the address");
  });

  it("is reached at the address that was checked", async () => {
    const device = new SimDevice();
    device.registers.set(0, 77);
    const server = await serveTcp({ 1: device });
    names.set("plant.test", ["127.0.0.1"]);
    expect(await read("plant.test", server.port)).toBe(77);
    vi.stubEnv("NODE_ENV", "production");
    await expect(read("plant.test", server.port)).rejects.toThrow("plant.test cannot be the address of a device");
    vi.unstubAllEnvs();
    await server.close();
  });

  it("is no way into the plant of another organisation, by whatever name", async () => {
    const [own, other] = [await as(a.engineer), await as(b.engineer)];
    const server = await serveTcp({ 1: new SimDevice(), 2: new SimDevice() });
    const at = { name: "x", model: "inv", port: server.port };
    const theirs = await own.meters.create({ ...at, host: "127.0.0.1" });
    names.set("mine.test", ["127.0.0.1"]);
    await expect(other.meters.create({ ...at, host: "mine.test", unitId: 2 })).rejects.toThrow("another organization");
    await expect(other.meters.create({ ...at, host: "mine.test" })).rejects.toThrow("already exists");
    // Registered while it led somewhere else.
    names.set("mine.test", ["10.0.0.9"]);
    const mine = await other.meters.create({ ...at, host: "mine.test", unitId: 2 });
    names.set("mine.test", ["127.0.0.1"]);
    await expect(read("mine.test", server.port)).rejects.toThrow("mine.test leads to the device of another organization");
    // The one that was there first goes on.
    expect(await read("127.0.0.1", server.port)).toBe(0);
    // Two names of one organisation's own plant are its own affair.
    await db.update(meters).set({ orgId: a.org }).where(eq(meters.id, mine.id));
    expect(await read("mine.test", server.port)).toBe(0);
    expect(theirs.orgId).toBe(a.org);
    await server.close();
  });

  it("behind a gateway of its own is not affected", async () => {
    const gateway = await addGateway(db, "transparent", undefined, a.org);
    const device = await addMeter(db, gateway, "inv");
    expect(await (await as(a.engineer)).meters.update({ id: device.id, name: "New name" })).toMatchObject({ name: "New name", host: null });
  });
});
