// Device-type model: the platform is meter-native but device-generic.
// A "device" (meters table) has a deviceType; each type has a canonical set of
// metric keys. Register maps (device_profiles) bind vendor models to these keys.

/** How often a device can be read at the most. Behind a gateway it shares a
 *  serial bus, and often a mobile network, with the others. */
export const LEAST_INTERVAL_SEC = { network: 1, gateway: 5 };

export const DEVICE_TYPES = ["meter", "inverter", "bess", "weather"] as const;
export type DeviceType = (typeof DEVICE_TYPES)[number];

export const DEVICE_TYPE_LABELS: Record<DeviceType, string> = {
  meter: "Energy meter",
  inverter: "PV inverter",
  bess: "Battery storage",
  weather: "Weather station",
};

// ─── Canonical metric keys per device type ───────────────────────────────────
// Meters keep the original 14 keys (contracts/modbus METRICS). The keys below
// extend the open key space for generation/storage assets. Alarm rules and
// telemetry storage accept ANY string key — these are the UI-known ones.

export const INVERTER_METRICS = [
  "dcPowerKw",
  "dcVoltageMppt1",
  "dcVoltageMppt2",
  "dcVoltageMppt3",
  "dcVoltageMppt4",
  "dcCurrentMppt1",
  "dcCurrentMppt2",
  "dcCurrentMppt3",
  "dcCurrentMppt4",
  "energyTodayKwh",
  "energyTotalKwh",
  "heatsinkTempC",
  "internalTempC",
  "statusCode",
  "faultCode",
] as const;

export const BESS_METRICS = [
  "socPercent",
  "sohPercent",
  "batteryVoltageV",
  "batteryCurrentA",
  "batteryPowerKw", // signed: + = discharging, - = charging
  "chargePowerKw",
  "dischargePowerKw",
  "chargeEnergyTodayKwh",
  "dischargeEnergyTodayKwh",
  "chargeEnergyTotalKwh",
  "dischargeEnergyTotalKwh",
  "cellTempMaxC",
  "cellTempMinC",
  "cyclesCount",
  "bmsStatusCode",
  "faultCode",
] as const;

export const WEATHER_METRICS = [
  "irradianceWm2",
  "ambientTempC",
  "moduleTempC",
  "windSpeedMs",
] as const;

// Units for the extended keys (meter keys live in METRIC_UNITS in modbus.ts)
export const EXTENDED_METRIC_UNITS: Record<string, string> = {
  dcPowerKw: "kW",
  dcVoltageMppt1: "V",
  dcVoltageMppt2: "V",
  dcVoltageMppt3: "V",
  dcVoltageMppt4: "V",
  dcCurrentMppt1: "A",
  dcCurrentMppt2: "A",
  dcCurrentMppt3: "A",
  dcCurrentMppt4: "A",
  energyTodayKwh: "kWh",
  energyTotalKwh: "kWh",
  heatsinkTempC: "°C",
  internalTempC: "°C",
  statusCode: "",
  faultCode: "",
  socPercent: "%",
  sohPercent: "%",
  batteryVoltageV: "V",
  batteryCurrentA: "A",
  batteryPowerKw: "kW",
  chargePowerKw: "kW",
  dischargePowerKw: "kW",
  chargeEnergyTodayKwh: "kWh",
  dischargeEnergyTodayKwh: "kWh",
  chargeEnergyTotalKwh: "kWh",
  dischargeEnergyTotalKwh: "kWh",
  cellTempMaxC: "°C",
  cellTempMinC: "°C",
  cyclesCount: "",
  bmsStatusCode: "",
  irradianceWm2: "W/m²",
  ambientTempC: "°C",
  moduleTempC: "°C",
  windSpeedMs: "m/s",
};

// Which key best represents "current power" per type (dashboard cards, trends)
export const PRIMARY_POWER_KEY: Record<DeviceType, string> = {
  meter: "activePowerKw",
  inverter: "activePowerKw",
  bess: "batteryPowerKw",
  weather: "irradianceWm2",
};

/** Counters of energy: they only go up, for as long as the device lives. */
export const ENERGY_COUNTERS = [
  "energyImportKwh",
  "energyExportKwh",
  "energyTotalKwh",
  "chargeEnergyTotalKwh",
  "dischargeEnergyTotalKwh",
] as const;
export type EnergyCounter = (typeof ENERGY_COUNTERS)[number];

export const isEnergyCounter = (key: string): key is EnergyCounter => (ENERGY_COUNTERS as readonly string[]).includes(key);

/** The counters that say what a kind of device has done with energy. */
export const COUNTERS_OF: Record<DeviceType, readonly EnergyCounter[]> = {
  meter: ["energyImportKwh", "energyExportKwh"],
  inverter: ["energyTotalKwh", "chargeEnergyTotalKwh", "dischargeEnergyTotalKwh"], // the last two: hybrids
  bess: ["chargeEnergyTotalKwh", "dischargeEnergyTotalKwh"],
  weather: [],
};

/** What a counter counts, as reports and interfaces call it. */
export const FLOW_OF = {
  energyImportKwh: "importKwh",
  energyExportKwh: "exportKwh",
  energyTotalKwh: "producedKwh",
  chargeEnergyTotalKwh: "chargedKwh",
  dischargeEnergyTotalKwh: "dischargedKwh",
} as const satisfies Record<EnergyCounter, string>;
export type EnergyFlow = (typeof FLOW_OF)[EnergyCounter];
export const ENERGY_FLOWS = Object.values(FLOW_OF);

/** A row in the database may hold a type this version does not know. */
export const asDeviceType = (type: string): DeviceType => ((DEVICE_TYPES as readonly string[]).includes(type) ? (type as DeviceType) : "meter");
