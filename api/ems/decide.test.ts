// From configuration and measurements to what each device should do: how the
// settings, the clock, the profiles and the measurements come together. The
// balance itself is tested in arbiter.test.ts and curtail.test.ts.
import { describe, expect, it } from "vitest";
import type { EmsDeviceState, EmsPeakShaving, EmsSchedule, GridLimitRow, Meter } from "@db/schema";
import { decide, deviceKey, planKwAt, scheduleDue } from "./decide";
import type { Profile, Snapshot } from "./load";

// Thursday 2026-08-13 22:30 UTC = Friday 00:30 in Skopje.
const NOW = Date.parse("2026-08-13T22:30:00Z");
const SETTLE_MS = 10_000;
const HOUR = 3_600_000;
const BATTERY = 10;
const GRID = 1;
const INVERTER = 20;
const SITE = 3;

const meter = (id: number, model: string, over: Partial<Meter> = {}) =>
  ({ id, name: `m${id}`, model, siteId: SITE, gatewayId: 1, orgId: 1, controlLockedAt: null, ...over }) as Meter;
const schedule = (over: Partial<EmsSchedule> = {}): EmsSchedule => ({
  id: 5,
  meterId: BATTERY,
  name: "s",
  dayOfWeekMask: 0b1111111,
  startMin: 0,
  endMin: 0,
  mode: "discharge",
  targetKw: 40,
  targetSoc: null,
  enabled: true,
  createdBy: null,
  orgId: 1,
  createdAt: new Date(0),
  ...over,
});
const readings = (values: Record<string, number>, ageMs = 1000) =>
  Object.fromEntries(Object.entries(values).map(([k, value]) => [k, { value, at: NOW - ageMs }]));

function snapshot(over: Partial<Snapshot> = {}): Snapshot {
  const battery = { address: 11, min: -100, max: 100, unit: "kW" };
  return {
    now: NOW,
    peaks: [],
    schedules: [],
    plans: new Map(),
    grids: [],
    assets: [],
    economics: new Map(),
    states: [],
    meters: new Map([meter(BATTERY, "BESS"), meter(GRID, "METER"), meter(INVERTER, "PV")].map((m) => [m.id, m])),
    profiles: new Map<string, Profile>([
      ["BESS", { controllable: { chargeDischargePowerKw: battery }, watchdog: null, signKnown: true }],
      ["PV", { controllable: { activePowerLimitPct: { address: 1, min: 0, max: 100 } }, watchdog: null, signKnown: false }],
      ["METER", { controllable: {}, watchdog: null, signKnown: false }],
    ]),
    siteOf: new Map([BATTERY, GRID, INVERTER].map((id) => [id, SITE])),
    timezones: new Map([[SITE, "Europe/Skopje"]]),
    readings: new Map(),
    ...over,
  };
}
const power = (s: Snapshot) => decide(s, SETTLE_MS).wants.get(deviceKey(BATTERY, "power"))?.want;
const plan = (kw: number, hoursAgo: number, limits = { minSoc: null as number | null, maxSoc: null as number | null }) => ({
  id: 9,
  source: "volttrade",
  setpoints: [{ ts: new Date(NOW - hoursAgo * HOUR).toISOString(), kw }],
  ...limits,
});

describe("scheduleDue", () => {
  const due = (over: Partial<EmsSchedule>, dow: number, min: number) => scheduleDue(schedule(over), dow, min);

  it("takes [start, end) on its weekdays, and all day when both are equal", () => {
    const window = { dayOfWeekMask: 0b0001000, startMin: 480, endMin: 600 }; // Wednesday 08:00–10:00
    expect([479, 480, 599, 600].map((m) => due(window, 3, m))).toEqual([false, true, true, false]);
    expect(due(window, 4, 500)).toBe(false);
    expect(due({}, 3, 1439)).toBe(true);
  });

  it("a window past midnight belongs to the day on which it starts", () => {
    const night = { dayOfWeekMask: 1 << 5, startMin: 1320, endMin: 120 }; // Friday 22:00–02:00
    expect(due(night, 5, 1320)).toBe(true);
    expect(due(night, 6, 119)).toBe(true); // Saturday 01:59 is still Friday night
    expect(due(night, 6, 120)).toBe(false);
    expect(due(night, 5, 60)).toBe(false); // Friday 01:00 was Thursday night
    expect(due(night, 6, 1320)).toBe(false);
  });
});

describe("planKwAt", () => {
  it("holds each setpoint until the next, in whatever order they are stored", () => {
    const at = (iso: string) => planKwAt([{ ts: "2026-08-13T12:00:00Z", kw: 0 }, { ts: "2026-08-13T10:00:00Z", kw: 10 }, { ts: "2026-08-13T11:00:00Z", kw: -20 }], Date.parse(iso));
    expect(at("2026-08-13T09:59:59Z")).toBeNull();
    expect(at("2026-08-13T10:00:00Z")).toBe(10);
    expect(at("2026-08-13T11:30:00Z")).toBe(-20);
    expect(at("2026-08-13T23:00:00Z")).toBe(0);
    expect(planKwAt([], NOW)).toBeNull();
  });
});

describe("the battery", () => {
  it("follows the schedule of its site's time zone", () => {
    // 00:30 on Friday there, though it is still Thursday in UTC.
    const friday = schedule({ dayOfWeekMask: 1 << 5, startMin: 0, endMin: 60 });
    expect(power(snapshot({ schedules: [friday] }))).toMatchObject({ target: 40, source: "schedule", ref: "5" });
    expect(power(snapshot({ schedules: [friday], timezones: new Map() }))).toBeUndefined();
  });

  it("follows a plan before a schedule, once the plan has a setpoint", () => {
    const schedules = [schedule()];
    expect(power(snapshot({ schedules, plans: new Map([[BATTERY, plan(-20, 1)]]) }))).toMatchObject({ target: -20, source: "plan", ref: "volttrade" });
    expect(power(snapshot({ schedules, plans: new Map([[BATTERY, plan(-20, -1)]]) }))).toMatchObject({ target: 40, source: "schedule" });
  });

  it("stays inside what its owner allows, whoever commands it", () => {
    const economics = new Map([[BATTERY, { meterId: BATTERY, maxPowerKw: 15, minSocPct: 20, maxSocPct: 90 } as never]]);
    const at = (soc: number | undefined, kw: number, ageMs?: number) =>
      power(snapshot({ economics, plans: new Map([[BATTERY, plan(kw, 1)]]), readings: soc === undefined ? new Map() : new Map([[BATTERY, readings({ socPercent: soc }, ageMs)]]) }));
    expect(at(50, 25)).toMatchObject({ target: 15, blocked: null });
    expect(at(20, 25)).toMatchObject({ target: 0, blocked: "low", reason: "charge 20 % at its minimum 20 %" });
    expect(at(20, -25)).toMatchObject({ target: -15 });
    expect(at(90, -25)).toMatchObject({ target: 0, blocked: "high" });
    expect(at(undefined, 25)).toMatchObject({ target: 0, blocked: "unknown" });
  });

  it("cannot be commanded without a profile that says how", () => {
    const profiles = new Map<string, Profile>([["BESS", { controllable: { overVoltage: { address: 1, min: 0, max: 900 } }, watchdog: null, signKnown: false }]]);
    expect(power(snapshot({ profiles, schedules: [schedule()] }))).toMatchObject({ target: 0, reason: expect.stringContaining("no register") });
  });

  it("is out of every calculation while it is stopped", () => {
    const s = snapshot({ schedules: [schedule()] });
    s.meters.set(BATTERY, meter(BATTERY, "BESS", { controlLockedAt: new Date(NOW) }));
    expect(power(s)).toBeUndefined();
  });

  it("counts with its own reading only when the profile says which way is discharge", () => {
    const state = {
      meterId: BATTERY, channel: "power", target: 40, applied: 40, source: "peak", ref: "1", blocked: null, status: "ok", changedAt: new Date(NOW - 60_000),
    } as EmsDeviceState;
    const peak: EmsPeakShaving = {
      id: 1, siteId: SITE, sourceMeterId: GRID, bessMeterId: BATTERY, thresholdKw: 100, hysteresisKw: 10, maxDischargeKw: 90, minSoc: null, sourceIncludesBess: true, enabled: true, orgId: 1, createdAt: new Date(0),
    } as EmsPeakShaving;
    // The meter shows 120; the battery was told 40 and delivers 30.
    const s = snapshot({ peaks: [peak], states: [state], readings: new Map([[GRID, readings({ activePowerKw: 120 })], [BATTERY, readings({ batteryPowerKw: 30 })]]) });
    expect(power(s)!.target).toBeCloseTo(55); // 150 of load, to 95
    s.profiles.get("BESS")!.signKnown = false;
    expect(power(s)!.target).toBeCloseTo(65); // 160 of load as far as anybody knows
  });
});

describe("the grid connection", () => {
  const grid = (over: Partial<GridLimitRow> = {}): GridLimitRow =>
    ({ id: 1, siteId: SITE, pccMeterId: GRID, maxExportKw: 50, maxImportKw: null, deadbandKw: 4, maxStepKw: 100, enabled: true, curtailKw: 0, orgId: 1, ...over }) as GridLimitRow;
  const asset = { id: 1, siteId: SITE, meterId: INVERTER, priority: 1, ratedKw: 100, enabled: true } as never;
  const limit = (s: Snapshot) => decide(s, SETTLE_MS).wants.get(deviceKey(INVERTER, "limit"))?.want;

  it("lets the battery give way before the panels", () => {
    // 90 kW of PV, 20 of load, and a plan to discharge 40: 110 would go out.
    const s = snapshot({
      grids: [grid()],
      assets: [asset],
      plans: new Map([[BATTERY, plan(40, 1)]]),
      readings: new Map([[GRID, readings({ activePowerKw: -70 })], [INVERTER, readings({ activePowerKw: 90 })], [BATTERY, readings({ batteryPowerKw: 0 })]]),
    });
    expect(power(s)).toMatchObject({ target: 0, source: "grid", ref: String(SITE) });
    expect(limit(s)).toMatchObject({ target: 68, source: "grid" }); // 22 kW less than the 90
    expect(decide(s, SETTLE_MS).sites).toEqual([{ siteId: SITE, pccMeterId: GRID, overKw: 20, curtailKw: 32, limit: "export" }]);
  });

  it("reports an import over the limit, which only a battery could change", () => {
    const s = snapshot({ grids: [grid({ maxExportKw: null, maxImportKw: 80 })], readings: new Map([[GRID, readings({ activePowerKw: 95 })]]) });
    expect(decide(s, SETTLE_MS).sites[0]).toMatchObject({ overKw: 15, limit: "import" });
  });

  it("does not claim to be inside the limit when the meter is silent", () => {
    expect(decide(snapshot({ grids: [grid()] }), SETTLE_MS).sites[0].overKw).toBeNull();
  });

  it("leaves out an inverter that cannot be limited", () => {
    const s = snapshot({ grids: [grid()], assets: [asset], readings: new Map([[GRID, readings({ activePowerKw: -70 })], [INVERTER, readings({ activePowerKw: 90 })]]) });
    s.profiles.get("PV")!.controllable = {};
    expect(limit(s)).toBeUndefined();
    expect(decide(s, SETTLE_MS).sites[0]).toMatchObject({ overKw: 20, curtailKw: 0 });
  });
});
