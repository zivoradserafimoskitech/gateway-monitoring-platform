// The layout of SunSpec's models, as registers and formulas for a profile.
// Offsets, types and units are those of the official definitions,
// github.com/sunspec/models (json/model_<n>.json).
//
// A device lists its models one after the other: "SunS" at address 40000 (on
// some at 50000 or 0), then for each model its number, its length, and its
// values. Model 1 comes first, with 66 or 65 registers; where the next one
// begins therefore differs by one from maker to maker, and more where others
// come in between. `at` is always the address of a model's number.
import type { RegisterDef, RegisterType } from "@contracts/modbus";
import type { DerivedDef, Reads } from "@contracts/profiles";

type Part = Pick<Reads, "registerMap" | "derived">;

const holding = (key: string, label: string, address: number, type: RegisterType, over: Partial<RegisterDef> = {}): RegisterDef => ({
  key,
  label,
  address,
  functionCode: 3,
  type,
  scale: 1,
  unit: "",
  ...over,
});

interface Scaled {
  key: string;
  label: string;
  unit: string;
  offset: number;
  type?: RegisterType;
  /** The scale factor that holds for it. */
  by: string;
  /** What the scaled number is divided by to get `unit`. */
  per?: number;
  min?: number;
  max?: number;
}

/** In many models a whole number has its power of ten in another register. */
function withScales(at: number, factors: Record<string, number>, values: Scaled[]): Part {
  return {
    registerMap: [
      ...values.map((v) => holding(`${v.key}Raw`, `${v.label}, without its scale`, at + v.offset, v.type ?? "u16", { helper: true })),
      ...Object.entries(factors).map(([key, offset]) => holding(key, "Scale factor (power of ten)", at + offset, "i16", { min: -10, max: 10, helper: true })),
    ],
    derived: values.map(
      ({ key, label, unit, by, per, min, max }): DerivedDef => ({
        key,
        label,
        unit,
        formula: `${key}Raw * 10 ^ ${by}${per ? ` / ${per}` : ""}`,
        ...(min === undefined ? {} : { min }),
        ...(max === undefined ? {} : { max }),
      }),
    ),
  };
}

export const together = (...parts: Part[]): Part => ({
  registerMap: parts.flatMap((p) => p.registerMap),
  derived: parts.flatMap((p) => p.derived),
});

/** Which model it is, to see whether the addresses are right. */
const modelNumber = (key: string, at: number, min: number, max = min): RegisterDef =>
  holding(key, min === max ? `Number of the model (${min})` : `Number of the model (${min} to ${max})`, at, "u16", { min, max });

/** Inverters with whole numbers and scale factors: 101 single-phase, 102 split
 *  phase, 103 three-phase. */
export const inverterWithScales = (at: number): Part =>
  together(
    {
      registerMap: [
        modelNumber("inverterModel", at, 101, 103),
        holding("statusCode", "Operating state", at + 38, "u16"),
        holding("vendorStatusCode", "Operating state, in the maker's own numbers", at + 39, "u16"),
        holding("eventFlags1", "Events (bits)", at + 40, "u32"),
      ],
      derived: [],
    },
    withScales(
      at,
      {
        currentSf: 6,
        voltageSf: 13,
        activePowerSf: 15,
        frequencySf: 17,
        apparentPowerSf: 19,
        reactivePowerSf: 21,
        powerFactorSf: 23,
        energySf: 26,
        dcCurrentSf: 28,
        dcVoltageSf: 30,
        dcPowerSf: 32,
        temperatureSf: 37,
      },
      [
        { key: "currentL1", label: "Current L1", unit: "A", offset: 3, by: "currentSf" },
        { key: "currentL2", label: "Current L2", unit: "A", offset: 4, by: "currentSf" },
        { key: "currentL3", label: "Current L3", unit: "A", offset: 5, by: "currentSf" },
        { key: "voltageL1L2", label: "Voltage L1–L2", unit: "V", offset: 7, by: "voltageSf" },
        { key: "voltageL2L3", label: "Voltage L2–L3", unit: "V", offset: 8, by: "voltageSf" },
        { key: "voltageL3L1", label: "Voltage L3–L1", unit: "V", offset: 9, by: "voltageSf" },
        { key: "voltageL1", label: "Voltage L1", unit: "V", offset: 10, by: "voltageSf" },
        { key: "voltageL2", label: "Voltage L2", unit: "V", offset: 11, by: "voltageSf" },
        { key: "voltageL3", label: "Voltage L3", unit: "V", offset: 12, by: "voltageSf" },
        { key: "activePowerKw", label: "Active power", unit: "kW", offset: 14, type: "i16", by: "activePowerSf", per: 1000 },
        { key: "frequencyHz", label: "Frequency", unit: "Hz", offset: 16, by: "frequencySf", min: 40, max: 70 },
        { key: "apparentPowerKva", label: "Apparent power", unit: "kVA", offset: 18, type: "i16", by: "apparentPowerSf", per: 1000 },
        { key: "reactivePowerKvar", label: "Reactive power", unit: "kvar", offset: 20, type: "i16", by: "reactivePowerSf", per: 1000 },
        // In percent.
        { key: "powerFactor", label: "Power factor", unit: "", offset: 22, type: "i16", by: "powerFactorSf", per: 100, min: -1, max: 1 },
        { key: "energyTotalKwh", label: "Energy in total", unit: "kWh", offset: 24, type: "u32", by: "energySf", per: 1000 },
        { key: "dcCurrentMppt1", label: "DC current", unit: "A", offset: 27, by: "dcCurrentSf" },
        { key: "dcVoltageMppt1", label: "DC voltage", unit: "V", offset: 29, by: "dcVoltageSf" },
        { key: "dcPowerKw", label: "DC power", unit: "kW", offset: 31, type: "i16", by: "dcPowerSf", per: 1000 },
        { key: "internalTempC", label: "Cabinet temperature", unit: "°C", offset: 33, type: "i16", by: "temperatureSf", min: -40, max: 125 },
        { key: "heatsinkTempC", label: "Heat sink temperature", unit: "°C", offset: 34, type: "i16", by: "temperatureSf", min: -40, max: 125 },
      ],
    ),
  );

/** Inverters with floating point numbers: 111 single-phase, 112 split phase,
 *  113 three-phase. */
export const inverterWithFloats = (at: number): Part => {
  const f = (key: string, label: string, offset: number, unit: string, over: Partial<RegisterDef> = {}) => holding(key, label, at + offset, "float32", { unit, ...over });
  return {
    registerMap: [
      modelNumber("inverterModel", at, 111, 113),
      f("currentL1", "Current L1", 4, "A"),
      f("currentL2", "Current L2", 6, "A"),
      f("currentL3", "Current L3", 8, "A"),
      f("voltageL1L2", "Voltage L1–L2", 10, "V"),
      f("voltageL2L3", "Voltage L2–L3", 12, "V"),
      f("voltageL3L1", "Voltage L3–L1", 14, "V"),
      f("voltageL1", "Voltage L1", 16, "V"),
      f("voltageL2", "Voltage L2", 18, "V"),
      f("voltageL3", "Voltage L3", 20, "V"),
      f("activePowerKw", "Active power", 22, "kW", { scale: 0.001 }),
      f("frequencyHz", "Frequency", 24, "Hz", { min: 40, max: 70 }),
      f("apparentPowerKva", "Apparent power", 26, "kVA", { scale: 0.001 }),
      f("reactivePowerKvar", "Reactive power", 28, "kvar", { scale: 0.001 }),
      // In percent.
      f("powerFactor", "Power factor", 30, "", { scale: 0.01, min: -1, max: 1 }),
      f("energyTotalKwh", "Energy in total", 32, "kWh", { scale: 0.001 }),
      f("dcCurrentMppt1", "DC current (only with one MPP tracker)", 34, "A"),
      f("dcVoltageMppt1", "DC voltage (only with one MPP tracker)", 36, "V"),
      f("dcPowerKw", "DC power", 38, "kW", { scale: 0.001 }),
      f("internalTempC", "Cabinet temperature", 40, "°C", { min: -40, max: 125 }),
      f("heatsinkTempC", "Heat sink temperature", 42, "°C", { min: -40, max: 125 }),
      holding("statusCode", "Operating state", at + 48, "u16"),
      holding("vendorStatusCode", "Operating state, in the maker's own numbers", at + 49, "u16"),
      holding("eventFlags1", "Events (bits)", at + 50, "u32"),
    ],
    derived: [],
  };
};

/** What the inverter is built for, model 120. */
export const nameplate = (at: number): Part =>
  withScales(at, { ratedPowerSf: 4 }, [{ key: "ratedPowerKw", label: "Rated power", unit: "kW", offset: 3, by: "ratedPowerSf", per: 1000 }]);

/** Where the power can be limited, model 123. */
export const controls = (at: number): Part =>
  together(
    { registerMap: [holding("activePowerLimitOn", "Power limit in force", at + 9, "u16")], derived: [] },
    withScales(at, { activePowerLimitSf: 23 }, [{ key: "activePowerLimitPct", label: "Power limit", unit: "%", offset: 5, by: "activePowerLimitSf" }]),
  );

/** A battery, model 802. It says nothing about which direction is positive. */
export const battery = (at: number): Part =>
  together(
    {
      registerMap: [
        modelNumber("batteryModel", at, 802),
        holding("cyclesCount", "Charging cycles", at + 14, "u32"),
        holding("chargeStatusCode", "Charge state", at + 16, "u16"),
        holding("controlMode", "Who controls it", at + 17, "u16"),
        holding("heartbeatCounter", "Heartbeat counter", at + 18, "u16"),
        holding("bmsStatusCode", "Battery state", at + 22, "u16"),
        holding("vendorStatusCode", "Battery state, in the maker's own numbers", at + 23, "u16"),
        holding("eventFlags1", "Events (bits)", at + 26, "u32"),
        holding("vendorEventFlags1", "Events of the maker (bits)", at + 30, "u32"),
        holding("inverterRequestCode", "What it asks of the inverter", at + 48, "u16"),
      ],
      derived: [],
    },
    withScales(
      at,
      {
        ratedEnergySf: 53,
        maxPowerSf: 54,
        socSf: 56,
        sohSf: 58,
        batteryVoltageSf: 59,
        cellVoltageSf: 60,
        batteryCurrentSf: 61,
        maxCurrentSf: 62,
        batteryPowerSf: 63,
      },
      [
        { key: "ratedEnergyKwh", label: "Rated energy", unit: "kWh", offset: 3, by: "ratedEnergySf", per: 1000 },
        { key: "maxChargePowerKw", label: "Highest charging power", unit: "kW", offset: 4, by: "maxPowerSf", per: 1000 },
        { key: "maxDischargePowerKw", label: "Highest discharging power", unit: "kW", offset: 5, by: "maxPowerSf", per: 1000 },
        { key: "socPercent", label: "State of charge", unit: "%", offset: 11, by: "socSf", min: 0, max: 100 },
        { key: "sohPercent", label: "State of health", unit: "%", offset: 13, by: "sohSf", min: 0, max: 100 },
        { key: "batteryVoltageV", label: "Battery voltage", unit: "V", offset: 34, by: "batteryVoltageSf" },
        { key: "cellVoltageMaxV", label: "Highest cell voltage", unit: "V", offset: 37, by: "cellVoltageSf" },
        { key: "cellVoltageMinV", label: "Lowest cell voltage", unit: "V", offset: 40, by: "cellVoltageSf" },
        { key: "cellVoltageAvgV", label: "Average cell voltage", unit: "V", offset: 43, by: "cellVoltageSf" },
        { key: "batteryCurrentA", label: "Battery current", unit: "A", offset: 44, type: "i16", by: "batteryCurrentSf" },
        { key: "maxChargeCurrentA", label: "Highest charging current", unit: "A", offset: 45, by: "maxCurrentSf" },
        { key: "maxDischargeCurrentA", label: "Highest discharging current", unit: "A", offset: 46, by: "maxCurrentSf" },
        { key: "batteryPowerKw", label: "Battery power", unit: "kW", offset: 47, type: "i16", by: "batteryPowerSf", per: 1000 },
      ],
    ),
  );

/** What a lithium-ion bank says besides, model 803: without its strings, whose
 *  blocks have 28 or 32 registers by the version of the model. */
export const lithiumIonBank = (at: number): Part =>
  together(
    {
      registerMap: [
        modelNumber("bankModel", at, 803),
        holding("stringCount", "Strings", at + 2, "u16"),
        holding("connectedStringCount", "Strings connected", at + 3, "u16"),
        holding("cellBalancingCount", "Cells being balanced", at + 21, "u16"),
      ],
      derived: [],
    },
    withScales(at, { moduleTemperatureSf: 23, stringCurrentSf: 24, stringVoltageSf: 27 }, [
      { key: "cellTempMaxC", label: "Hottest module", unit: "°C", offset: 4, type: "i16", by: "moduleTemperatureSf", min: -40, max: 125 },
      { key: "cellTempMinC", label: "Coldest module", unit: "°C", offset: 7, type: "i16", by: "moduleTemperatureSf", min: -40, max: 125 },
      { key: "batteryTempAvgC", label: "Average module temperature", unit: "°C", offset: 10, type: "i16", by: "moduleTemperatureSf", min: -40, max: 125 },
      { key: "stringVoltageMaxV", label: "Highest string voltage", unit: "V", offset: 11, by: "stringVoltageSf" },
      { key: "stringVoltageMinV", label: "Lowest string voltage", unit: "V", offset: 13, by: "stringVoltageSf" },
      { key: "stringCurrentMaxA", label: "Highest string current", unit: "A", offset: 16, type: "i16", by: "stringCurrentSf" },
      { key: "stringCurrentMinA", label: "Lowest string current", unit: "A", offset: 18, type: "i16", by: "stringCurrentSf" },
    ]),
  );
