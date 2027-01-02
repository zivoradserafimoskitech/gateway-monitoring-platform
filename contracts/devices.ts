// Kinds of devices, and which of their quantities the platform works with. All
// that it knows by name is in contracts/metric-names.ts; a profile may have more.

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
