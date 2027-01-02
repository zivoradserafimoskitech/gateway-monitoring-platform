// The profiles the platform comes with: that they make sense, that SunSpec's
// models are read where SunSpec says they are, and what becomes of a library
// that an installation already has.
import { readFileSync } from "node:fs";
import { eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { METRIC_NAMES, metricUnit } from "@contracts/metric-names";
import type { RegisterDef } from "@contracts/modbus";
import { changedReadings, checkReads, quantitiesOf } from "@contracts/profiles";
import { asStateList, readStateList } from "@contracts/state-list";
import { stateTexts } from "@contracts/state-texts.mk";
import { PROFILE_HISTORY } from "@db/profile-history";
import { deviceProfiles } from "@db/schema";
import type { DeviceProfile, InsertDeviceProfile } from "@db/schema";
import { compiled, addDerived } from "../api/ingest/derived";
import { buildBlocks, decodeRegisters, mapForUnit } from "../api/modbus";
import { definitionOf, fingerprint, LIBRARY, originOf, readsOf, upgradeOf, type LibraryProfile } from "../api/profiles/library";
import type { Decoded } from "../api/telemetry/types";
import { SUNSPEC_LAYOUT } from "./fixtures/sunspec-layout";
import { createTestDatabase, MYSQL_TEST_URL } from "./helpers/database";

const inLibrary = (model: string): LibraryProfile => LIBRARY.find((p) => p.model === model)!;
/** As the library had them in December 2026. */
const before: Record<string, RegisterDef[]> = JSON.parse(readFileSync("tests/fixtures/library-2026.json", "utf8"));

describe("the library of device profiles", () => {
  const all = LIBRARY.map((p) => ({ p, reads: readsOf(definitionOf(p) as unknown as DeviceProfile) }));

  it("has no model twice, and each makes sense", () => {
    expect(new Set(LIBRARY.map((p) => p.model)).size).toBe(LIBRARY.length);
    for (const { p, reads } of all) expect(() => checkReads(reads), p.model).not.toThrow();
  });

  it("counts in the platform's units", () => {
    const wrong = all.flatMap(({ p, reads }) =>
      quantitiesOf(reads).flatMap((q) => (q.key in METRIC_NAMES && q.unit !== metricUnit(q.key) ? [`${p.model}: ${q.key} in "${q.unit}", not "${metricUnit(q.key)}"`] : [])),
    );
    expect(wrong).toEqual([]);
  });

  it("is known by the registers it has now, so that installations can be brought up to date", () => {
    const missing = LIBRARY.filter((p) => PROFILE_HISTORY[p.model]?.at(-1) !== fingerprint(p.registerMap)).map(
      (p) => `add "${fingerprint(p.registerMap)}" at the end of "${p.model}" in db/profile-history.ts`,
    );
    expect(missing).toEqual([]);
  });

  it("describes states in a way that can be edited on the page", () => {
    for (const { p, reads } of all) {
      for (const [key, def] of Object.entries(reads.states)) expect(readStateList(asStateList(def), def.bits === true), `${p.model}.${key}`).toEqual(def);
    }
  });

  it("says in Macedonian what states mean", () => {
    const texts = new Set(all.flatMap(({ reads }) => Object.values(reads.states).flatMap((s) => s.texts.map((t) => t.text))));
    expect([...texts].filter((text) => !(text in stateTexts))).toEqual([]);
    expect(Object.keys(stateTexts).filter((text) => !texts.has(text))).toEqual([]);
  });

  it("does not read where it does not know anything to be", () => {
    // Their makers publish no register list; they once had invented addresses.
    for (const model of ["ingeteam-ingelec", "power-electronics-fs", "enphase-iq", "hopewind-hope", "kstar-blue-g3", "dyness-bess", "sunspec-storage"]) {
      expect(buildBlocks(mapForUnit(inLibrary(model).registerMap, { modbusAddress: 1, host: null, unitId: null })), model).toEqual([]);
    }
  });
});

// ─── SunSpec ─────────────────────────────────────────────────────────────────

const WORDS: Record<string, number> = { acc32: 2, uint32: 2, bitfield32: 2, float32: 2 };

/** The registers of a device with these models one after the other, filled by
 *  the names of their points. What has no value says so as SunSpec has it. */
function sunspecDevice(firstAt: number, ...models: Array<[id: number, values: Record<string, number>]>): Map<number, number> {
  const registers = new Map([[40000, 0x5375], [40001, 0x6e53], [40002, 1], [40003, 66]]);
  let at = firstAt;
  for (const [id, values] of models) {
    const points = SUNSPEC_LAYOUT[id].split(" ").map((p) => p.split(":"));
    const length = points.reduce((sum, [, type]) => sum + (WORDS[type] ?? 1), 0) - 2;
    const left = new Set(Object.keys(values));
    for (const [name, type] of points) {
      const words = WORDS[type] ?? 1;
      const buf = Buffer.alloc(words * 2, 0xff);
      const value = name === "ID" ? id : name === "L" ? length : values[name];
      left.delete(name);
      if (type === "float32") buf.writeFloatBE(value ?? NaN);
      else if (value !== undefined) buf.writeIntBE(value > 2 ** (words * 16 - 1) - 1 ? value - 2 ** (words * 16) : value, 0, words * 2);
      else if (["int16", "sunssf"].includes(type)) buf.writeUInt16BE(0x8000);
      for (let w = 0; w < words; w++) registers.set(at++, buf.readUInt16BE(w * 2));
    }
    expect([...left], `points of model ${id}`).toEqual([]);
  }
  return registers.set(at, 0xffff).set(at + 1, 0); // the end
}

/** Read a device as the platform does. */
function read(model: string, registers: Map<number, number>): Decoded {
  const { registerMap, derived = [] } = inLibrary(model);
  const all: Decoded = { values: {}, rejected: {} };
  for (const block of buildBlocks(registerMap)) {
    const data = Buffer.alloc(block.words * 2);
    for (let w = 0; w < block.words; w++) data.writeUInt16BE(registers.get(block.start + w) ?? 0, w * 2);
    const { values, rejected } = decodeRegisters(block.defs, data, block.start);
    Object.assign(all.values, values);
    Object.assign(all.rejected, rejected);
  }
  addDerived(all, compiled(model, derived, null));
  for (const d of registerMap) {
    if (!d.helper) continue;
    delete all.values[d.key];
    delete all.rejected[d.key];
  }
  return all;
}

describe("SunSpec devices", () => {
  // What the sun gives at noon, as a device of 100 kW says it.
  const whole = {
    A: 1450, AphA: 483, AphB: 484, AphC: 485, A_SF: -1, PPVphAB: 3981, PPVphBC: 3982, PPVphCA: 3983, PhVphA: 2301, PhVphB: 2302, PhVphC: 2303, V_SF: -1,
    W: 9870, W_SF: 1, Hz: 5001, Hz_SF: -2, VA: 9890, VA_SF: 1, VAr: -520, VAr_SF: 1, PF: -998, PF_SF: -1, WH: 3_123_456_789, WH_SF: 0,
    DCA: 1521, DCA_SF: -1, DCV: 6641, DCV_SF: -1, DCW: 1010, DCW_SF: 2, TmpCab: 412, TmpSnk: 533, Tmp_SF: -1, St: 4, StVnd: 77, Evt1: 1 << 7,
  };
  const says = {
    inverterModel: 103, currentL1: 48.3, currentL2: 48.4, currentL3: 48.5, voltageL1L2: 398.1, voltageL2L3: 398.2, voltageL3L1: 398.3,
    voltageL1: 230.1, voltageL2: 230.2, voltageL3: 230.3, activePowerKw: 98.7, frequencyHz: 50.01, apparentPowerKva: 98.9, reactivePowerKvar: -5.2,
    powerFactor: -0.998, energyTotalKwh: 3_123_456.789, dcCurrentMppt1: 152.1, dcVoltageMppt1: 664.1, dcPowerKw: 101, internalTempC: 41.2, heatsinkTempC: 53.3,
    statusCode: 4, vendorStatusCode: 77, eventFlags1: 128,
  };
  const around = { ratedPowerKw: 100, activePowerLimitPct: 75, activePowerLimitOn: 1 };
  const nameplate = { WRtg: 10000, WRtg_SF: 1 };
  const controls = { WMaxLimPct: 7500, WMaxLimPct_SF: -2, WMaxLim_Ena: 1 };

  it("with whole numbers are read by every profile that is for them", () => {
    const device = (firstAt: number) => sunspecDevice(firstAt, [103, whole], [120, nameplate], [123, controls]);
    expect(read("sunspec-inverter-103", device(40070)).values).toEqual({ ...says, ...around });
    for (const [model, firstAt] of [["abb-fimer-sunspec", 40070], ["delta-rpi", 40070], ["kaco-blueplanet", 40070], ["solaredge-sunspec", 40069]] as const) {
      expect(read(model, device(firstAt)).values, model).toEqual(says);
    }
  });

  it("with floating point numbers as well", () => {
    const floats = {
      A: 145, AphA: 48.25, AphB: 48.5, AphC: 48.75, PPVphAB: 398.125, PPVphBC: 398.25, PPVphCA: 398.5, PhVphA: 230.125, PhVphB: 230.25, PhVphC: 230.5,
      W: 98_700, Hz: 50, VA: 98_900, VAr: -5200, PF: -99.75, WH: 123_456_000, DCA: 152.25, DCV: 664.5, DCW: 101_000, TmpCab: 41.25, TmpSnk: 53.5, St: 4, StVnd: 77, Evt1: 128,
    };
    const device = (firstAt: number) => sunspecDevice(firstAt, [113, floats], [120, nameplate], [123, controls]);
    const inFloats = {
      ...says, inverterModel: 113, currentL1: 48.25, currentL2: 48.5, currentL3: 48.75, voltageL1L2: 398.125, voltageL2L3: 398.25, voltageL3L1: 398.5,
      voltageL1: 230.125, voltageL2: 230.25, voltageL3: 230.5, frequencyHz: 50, powerFactor: -0.9975, energyTotalKwh: 123_456, dcCurrentMppt1: 152.25,
      dcVoltageMppt1: 664.5, internalTempC: 41.25, heatsinkTempC: 53.5,
    };
    expect(read("sunspec-inverter-111", device(40070)).values).toEqual({ ...inFloats, ...around });
    expect(read("fronius-sunspec", device(40069)).values).toEqual(inFloats);
  });

  it("have their limit where the profile writes it, in the scale it writes", () => {
    for (const [model, inverter] of [["sunspec-inverter-103", 103], ["sunspec-inverter-111", 113]] as const) {
      const registers = sunspecDevice(40070, [inverter, {}], [120, nameplate], [123, controls]);
      const { address, scale } = inLibrary(model).controllable!.activePowerLimitPct;
      expect(registers.get(address)! / scale!, model).toBe(75);
    }
  });

  it("with one phase, or asleep, say what they have and why not the rest", () => {
    const night = sunspecDevice(40070, [103, { AphA: 0, A_SF: -1, PhVphA: 2301, V_SF: -1, W_SF: 1, WH: 500_000, WH_SF: 0, St: 2 }], [120, nameplate], [123, controls]);
    const { values, rejected } = read("sunspec-inverter-103", night);
    expect(values).toEqual({ inverterModel: 103, currentL1: 0, voltageL1: 230.1, energyTotalKwh: 500, statusCode: 2, ...around });
    expect(rejected).toMatchObject({ activePowerKw: ["none", null], voltageL2: ["none", null], dcPowerKw: ["none", null] });
  });

  it("whose models are somewhere else are not taken for what they are not", () => {
    // Model 1 of this one has 65 registers, and everything is one lower.
    const shifted = sunspecDevice(40069, [103, whole], [120, nameplate], [123, controls]);
    expect(read("sunspec-inverter-103", shifted).rejected.inverterModel).toEqual(["range", 50]); // the model's length
  });

  it("that are batteries as well", () => {
    const bank = {
      WHRtg: 2150, WHRtg_SF: 2, WChaRteMax: 1000, WDisChaRteMax: 1100, WChaDisChaMax_SF: 2, SoC: 655, SoC_SF: -1, SoH: 98, SoH_SF: 0, NCyc: 70_000, ChaSt: 4, LocRemCtl: 0,
      Hb: 321, State: 3, StateVnd: 9, Evt1: 1 << 10, EvtVnd1: 5, V: 7681, V_SF: -1, CellVMax: 3345, CellVMin: 3321, CellVAvg: 3333, CellV_SF: -3, A: -250, A_SF: -1,
      AChaMax: 160, ADisChaMax: 170, AMax_SF: 0, W: -192, W_SF: 2, ReqInvState: 0,
    };
    const lithium = {
      NStr: 4, NStrCon: 3, ModTmpMax: 291, ModTmpMin: 251, ModTmpAvg: 270, ModTmp_SF: -1, StrVMax: 7691, StrVMin: 7671, V_SF: -1, StrAMax: -61, StrAMin: -64, A_SF: -1, NCellBal: 12,
    };
    const inBattery = {
      batteryModel: 802, cyclesCount: 70_000, chargeStatusCode: 4, controlMode: 0, heartbeatCounter: 321, bmsStatusCode: 3, vendorStatusCode: 9, eventFlags1: 1024, vendorEventFlags1: 5,
      inverterRequestCode: 0, ratedEnergyKwh: 215, maxChargePowerKw: 100, maxDischargePowerKw: 110, socPercent: 65.5, sohPercent: 98, batteryVoltageV: 768.1, cellVoltageMaxV: 3.345,
      cellVoltageMinV: 3.321, cellVoltageAvgV: 3.333, batteryCurrentA: -25, maxChargeCurrentA: 160, maxDischargeCurrentA: 170, batteryPowerKw: -19.2,
    };
    const device = sunspecDevice(40070, [802, bank], [803, lithium]);
    expect(read("sunspec-bess-802", device).values).toEqual(inBattery);
    expect(read("sunspec-bess-803", device).values).toEqual({
      ...inBattery, bankModel: 803, stringCount: 4, connectedStringCount: 3, cellBalancingCount: 12, cellTempMaxC: 29.1, cellTempMinC: 25.1, batteryTempAvgC: 27,
      stringVoltageMaxV: 769.1, stringVoltageMinV: 767.1, stringCurrentMaxA: -6.1, stringCurrentMinA: -6.4,
    });
  });
});

// ─── An installation that is older than the library ──────────────────────────

const stored = (model: string, over: Partial<DeviceProfile> = {}): DeviceProfile => {
  const { brand, label, deviceType, protocol } = inLibrary(model);
  return {
    id: 1, model, orgId: null, label, brand, deviceType, protocol, registerMap: before[model], derived: null, states: null, source: "vendor", sourceUrl: null, sourceDocument: null,
    notes: null, controllable: null, watchdog: null, verificationStatus: "draft", allowUnverifiedControl: false, dischargePositive: null, ...over,
  } as DeviceProfile;
};

describe("a profile that an installation has", () => {
  it("is known to come from the library, also under another name", () => {
    const copy = { orgId: 7, model: "Our inverter@7", brand: "Solis" };
    expect(originOf(stored("solis-ginlong"))).toEqual({ profile: inLibrary("solis-ginlong"), outdated: true });
    expect(originOf(stored("solis-ginlong", copy))).toEqual({ profile: inLibrary("solis-ginlong"), outdated: true });
    // The same as it is there now.
    const now = definitionOf(inLibrary("solis-ginlong")) as Partial<DeviceProfile>;
    expect(originOf(stored("solis-ginlong", now))).toBeNull();
    expect(originOf(stored("solis-ginlong", { ...now, ...copy }))).toBeNull();
    // Registers that somebody has changed are not the library's any more, only
    // the name is.
    const own = before["solis-ginlong"].map((d) => ({ ...d, address: d.address + 1 }));
    expect(originOf(stored("solis-ginlong", { registerMap: own }))).toEqual({ profile: inLibrary("solis-ginlong"), outdated: false });
    expect(originOf(stored("solis-ginlong", { ...copy, registerMap: own }))).toBeNull();
  });

  it("is brought up to date when nobody has touched it", () => {
    const library = inLibrary("solis-ginlong");
    expect(upgradeOf(stored("solis-ginlong"), library)).toEqual({ ...definitionOf(library), dischargePositive: null }); // another sign
    expect(upgradeOf(stored("sunspec-inverter-103"), inLibrary("sunspec-inverter-103"))).toEqual(definitionOf(inLibrary("sunspec-inverter-103")));
    expect(upgradeOf(stored("solis-ginlong", definitionOf(library) as Partial<DeviceProfile>), library)).toBeNull();
  });

  it("is left for a person to decide when devices may be commanded by it", () => {
    const library = inLibrary("solis-ginlong");
    for (const over of [{ verificationStatus: "bench_verified" }, { verificationStatus: "field_verified" }, { allowUnverifiedControl: true }] as Array<Partial<DeviceProfile>>) {
      expect(upgradeOf(stored("solis-ginlong", over), library)).toBe("ask");
    }
  });

  it("keeps the registers somebody has entered, and gets what follows from them", () => {
    const library = inLibrary("pylontech-bess");
    const own = before["pylontech-bess"].map((d) => (d.key === "socPercent" ? { ...d, scale: 0.1 } : d));
    const added = upgradeOf(stored("pylontech-bess", { registerMap: own, verificationStatus: "field_verified" }), library)!;
    expect(added).toEqual({ derived: library.derived });
    // The direction of this battery is on record for what its profile had then:
    // nothing is added that would be counted by it.
    expect(upgradeOf(stored("pylontech-bess", { registerMap: own, dischargePositive: true }), library)).toBeNull();
    // Nor what cannot be worked out, nor what somebody has removed.
    expect(upgradeOf(stored("pylontech-bess", { registerMap: own.filter((d) => d.key !== "batteryCurrentA") }), library)).toBeNull();
    expect(upgradeOf(stored("pylontech-bess", { registerMap: own, derived: [] }), library)).toBeNull();
  });

  it("is meant by the same fingerprint however a database has put it down", () => {
    const turned = before["solis-ginlong"].map((d) => Object.fromEntries(Object.entries(d).reverse()) as unknown as RegisterDef);
    expect(fingerprint(turned)).toBe(fingerprint(before["solis-ginlong"]));
    expect(fingerprint([...before["solis-ginlong"]].reverse())).not.toBe(fingerprint(before["solis-ginlong"]));
  });
});

describe.skipIf(!MYSQL_TEST_URL)("preparing the database again", () => {
  let db: ReturnType<(typeof import("../api/queries/connection"))["getDb"]>;
  let drop: () => Promise<void>;
  let seedProfiles: (typeof import("../api/setup/seed"))["seedProfiles"];

  beforeAll(async () => {
    ({ drop } = await createTestDatabase("library"));
    db = (await import("../api/queries/connection")).getDb();
    ({ seedProfiles } = await import("../api/setup/seed"));
  });
  afterAll(() => drop?.());
  beforeEach(async () => void (await db.delete(deviceProfiles)));

  const put = async (model: string, over: Partial<InsertDeviceProfile> = {}): Promise<number> => {
    const { id: _, ...row } = stored(inLibrary(model) ? model : "solis-ginlong");
    return (await db.insert(deviceProfiles).values({ ...row, model, ...over }).$returningId())[0].id;
  };
  const row = async (id: number) => (await db.select().from(deviceProfiles).where(eq(deviceProfiles.id, id)))[0];

  it("adds what is missing, once", async () => {
    const first = await seedProfiles(db);
    expect(first).toEqual({ added: LIBRARY.map((p) => p.model), updated: [], toLookAt: [] });
    const all = await db.select().from(deviceProfiles);
    for (const p of LIBRARY) {
      const there = all.find((x) => x.model === p.model)!;
      expect(there, p.model).toMatchObject({ orgId: null, label: p.label, deviceType: p.deviceType, verificationStatus: "draft", allowUnverifiedControl: false, dischargePositive: null });
      expect(readsOf(there), p.model).toEqual(readsOf(definitionOf(p) as unknown as DeviceProfile));
      expect(originOf(there), p.model).toBeNull();
    }
    expect(await seedProfiles(db)).toEqual({ added: [], updated: [], toLookAt: [] });
  });

  it("corrects what is as it was, and nothing that people have changed or rely on", async () => {
    const plain = await put("solis-ginlong", { dischargePositive: false });
    const verified = await put("sunspec-inverter-103", { verificationStatus: "field_verified", verifiedNotes: "Serial 1" });
    const entered = before["pylontech-bess"].map((d) => ({ ...d, address: d.address + 1 }));
    const own = await put("pylontech-bess", { registerMap: entered, label: "Ours" });
    const copy = await put("solis-ginlong@5", { orgId: 5, registerMap: before["solis-ginlong"] });
    const models = ["solis-ginlong", "sunspec-inverter-103", "pylontech-bess"];
    const library = LIBRARY.filter((p) => models.includes(p.model));
    expect(await seedProfiles(db, library)).toEqual({ added: [], updated: expect.arrayContaining(["solis-ginlong", "pylontech-bess"]), toLookAt: ["sunspec-inverter-103"] });

    expect(readsOf(await row(plain))).toEqual(readsOf(definitionOf(inLibrary("solis-ginlong")) as unknown as DeviceProfile));
    expect((await row(plain)).dischargePositive).toBeNull(); // found out with what it read before
    expect(await row(verified)).toMatchObject({ registerMap: before["sunspec-inverter-103"], derived: null, verificationStatus: "field_verified", verifiedNotes: "Serial 1" });
    expect(await row(own)).toMatchObject({ registerMap: entered, label: "Ours", derived: inLibrary("pylontech-bess").derived });
    expect(await row(copy)).toMatchObject({ registerMap: before["solis-ginlong"], derived: null, states: null, orgId: 5 });
    expect(originOf(await row(copy))).toMatchObject({ outdated: true });
    // Once: whoever then removes something again is not overruled.
    await db.update(deviceProfiles).set({ derived: [], states: {} }).where(inArray(deviceProfiles.id, [plain, own]));
    expect(await seedProfiles(db, library)).toEqual({ added: [], updated: [], toLookAt: ["sunspec-inverter-103"] });
  });

  it("does not change which readings control depends on without saying so", () => {
    // Battery power has become a formula: the direction found out before is void.
    expect(changedReadings({ registerMap: before["solis-ginlong"], derived: [] }, readsOf(definitionOf(inLibrary("solis-ginlong")) as unknown as DeviceProfile))).toEqual(["batteryPowerKw"]);
  });
});
