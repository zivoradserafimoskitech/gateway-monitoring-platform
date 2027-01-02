// What a measured quantity is called, for people. Profiles may define keys of
// their own; those are shown as they are.
import { EXTENDED_METRIC_UNITS } from "./devices";
import { METRIC_UNITS } from "./modbus";

/** What a quantity may be called in a profile: also a column, a JSON key and a
 *  name in formulas. */
export const METRIC_KEY_RE = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

export const METRIC_NAMES: Record<string, string> = {
  voltageL1: "Voltage L1",
  voltageL2: "Voltage L2",
  voltageL3: "Voltage L3",
  currentL1: "Current L1",
  currentL2: "Current L2",
  currentL3: "Current L3",
  activePowerKw: "Active power",
  reactivePowerKvar: "Reactive power",
  apparentPowerKva: "Apparent power",
  powerFactor: "Power factor",
  frequencyHz: "Frequency",
  energyImportKwh: "Imported energy",
  energyExportKwh: "Exported energy",
  demandKw: "Power demand",
  dcPowerKw: "DC power",
  dcVoltageMppt1: "DC voltage MPPT 1",
  dcVoltageMppt2: "DC voltage MPPT 2",
  dcVoltageMppt3: "DC voltage MPPT 3",
  dcVoltageMppt4: "DC voltage MPPT 4",
  dcCurrentMppt1: "DC current MPPT 1",
  dcCurrentMppt2: "DC current MPPT 2",
  dcCurrentMppt3: "DC current MPPT 3",
  dcCurrentMppt4: "DC current MPPT 4",
  energyTodayKwh: "Energy today",
  energyTotalKwh: "Energy in total",
  heatsinkTempC: "Heat sink temperature",
  internalTempC: "Internal temperature",
  statusCode: "State",
  faultCode: "Fault",
  socPercent: "State of charge",
  sohPercent: "State of health",
  batteryVoltageV: "Battery voltage",
  batteryCurrentA: "Battery current",
  batteryPowerKw: "Battery power",
  chargePowerKw: "Charging power",
  dischargePowerKw: "Discharging power",
  chargeEnergyTodayKwh: "Energy charged today",
  dischargeEnergyTodayKwh: "Energy discharged today",
  chargeEnergyTotalKwh: "Energy charged in total",
  dischargeEnergyTotalKwh: "Energy discharged in total",
  cellTempMaxC: "Hottest cell",
  cellTempMinC: "Coldest cell",
  cyclesCount: "Charging cycles",
  bmsStatusCode: "Battery state",
  irradianceWm2: "Irradiance",
  ambientTempC: "Ambient temperature",
  moduleTempC: "Module temperature",
  windSpeedMs: "Wind speed",
};

/** In English, as the server writes it; `serverMessage` says it otherwise. */
export const metricName = (key: string): string => METRIC_NAMES[key] ?? key;

export const metricUnit = (key: string): string => (METRIC_UNITS as Record<string, string>)[key] ?? EXTENDED_METRIC_UNITS[key] ?? "";
