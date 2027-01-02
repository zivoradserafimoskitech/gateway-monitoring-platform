// The simulated devices of the demo and of the end-to-end checks: what they
// say is read by the platform as what they mean, with every profile of the
// library whose registers are known.
import { createServer, type AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { quantitiesOf, statesIn } from "@contracts/profiles";
import type { DeviceProfile, Meter } from "@db/schema";
import { readDeviceRegisters } from "../api/profile-import/preview";
import { definitionOf, LIBRARY, readsOf } from "../api/profiles/library";
import { closeModbusConnections } from "../api/lib/modbus-tcp";
import { startSimulator, type SimHandle } from "../scripts/device-simulator";

const NOON = Date.parse("2026-06-15T13:00:00"); // local, as the sun in there is
const CAPACITY = 20;
const profiles = LIBRARY.filter((p) => ["inverter", "bess"].includes(p.deviceType) && p.model !== "sunspec-common" && p.registerMap.some((d) => !d.noAddress));

const freePort = (): Promise<number> =>
  new Promise((resolve) => {
    const server = createServer().listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      server.close(() => resolve(port));
    });
  });

describe("simulated devices", () => {
  let sim: SimHandle;
  const unitOf = (model: string) => profiles.findIndex((p) => p.model === model) + 2;

  beforeAll(async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: NOON });
    sim = await startSimulator({
      port: await freePort(),
      host: "127.0.0.1",
      profiles,
      // One unit for each; the strings of an ESMU have their registers by it.
      devices: profiles.map((p) => ({ unitId: unitOf(p.model), model: p.model, capacityKw: CAPACITY })),
      tickMs: 100,
    });
  });
  afterAll(async () => {
    vi.useRealTimers();
    closeModbusConnections();
    await sim?.stop();
  });

  async function read(model: string) {
    const reads = readsOf(definitionOf(profiles.find((p) => p.model === model)!) as unknown as DeviceProfile);
    const meter = { id: 1, name: model, model, host: "127.0.0.1", port: sim.port, unitId: unitOf(model), modbusAddress: 1 } as Meter;
    const { ok, error, values } = await readDeviceRegisters(meter, reads.registerMap, reads.derived);
    expect([ok, error], model).toEqual([true, undefined]);
    const said = Object.fromEntries(quantitiesOf(reads).map(({ key }) => [key, values[key]]));
    const states = Object.entries(reads.states).flatMap(([key, def]) => (said[key]?.value === undefined ? [] : statesIn(def, said[key].value).map((s) => ({ key, ...s }))));
    return { said, states };
  }

  it("are read as what they mean, and report no faults that they do not have", async () => {
    for (const { model, deviceType } of profiles) {
      const { said, states } = await read(model);
      const near = (key: string, expected: number, within: number) => {
        if (!(key in said)) return;
        expect(said[key].value, `${model}: ${key} ${said[key].error ?? ""}`).toBeGreaterThan(expected - within);
        expect(said[key].value, `${model}: ${key}`).toBeLessThan(expected + within);
      };
      near("frequencyHz", 50, 0.1);
      near("voltageL1", 232, 2);
      near("voltageL1L2", 402, 4);
      near("socPercent", 56, 2);
      // Charging at noon, and discharging counts as positive.
      near("batteryPowerKw", -0.9 * CAPACITY, 1);
      if (deviceType === "inverter") {
        near("activePowerKw", 0.96 * CAPACITY, 0.05 * CAPACITY);
        near("dcPowerKw", 0.98 * CAPACITY, 0.06 * CAPACITY);
        near("energyTotalKwh", 12_000, 20);
        near("internalTempC", 45, 2);
        if ("statusCode" in said) expect(states.find((s) => s.key === "statusCode")?.text, model).toMatch(/^(Running|In order)$/);
      }
      expect(states.filter((s) => s.level), model).toEqual([]);
    }
  });

  it("say what is wrong with them when something is", async () => {
    for (const { model } of profiles) sim.setFault(unitOf(model), model === "huawei-sun2000" ? 2032 : 1);
    await new Promise((resolve) => setTimeout(resolve, 250));
    const silent: string[] = [];
    for (const { model, states } of profiles) {
      if (!Object.values(states ?? {}).some((s) => s.others || s.texts.some((t) => t.level))) continue; // it cannot say so
      const faults = (await read(model)).states.filter((s) => s.level);
      if (faults.length === 0) silent.push(model);
      if (model === "huawei-sun2000") expect(faults).toEqual([{ key: "faultCode", code: 2032, text: "No grid", level: "warning" }]);
    }
    expect(silent).toEqual([]);
  });
});
