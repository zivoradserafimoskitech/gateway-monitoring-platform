// Profiles for devices that follow SunSpec and have no profile of their own in
// the library: three for reading their models where they usually are, two for
// batteries.
//
// Usual means: "SunS" at address 40000, model 1 with 66 registers, then the
// inverter (40070), its nameplate (120) and its controls (123). Look at the
// values of a live device before using one (Settings, Profiles, "Verify"): the
// number of the model is read too, and is refused when something else is there.
// The addresses are then off; they can be corrected in a copy.
//
// The batteries are after models 802 and 803, which SunSpec has in TEST status:
//   SunSpec Energy Storage Models, document 12032, D4rev0
//   https://sunspec.org/wp-content/uploads/2019/08/SunSpec-Alliance-Specification-Energy-Storage-ModelsD4rev0.pdf
//   github.com/sunspec/models, json/model_802.json and model_803.json at 7abdf89
// They have no register for the power of the battery: that is set at its
// inverter, or in registers of the maker's own.
import type { ControllableMap } from "../api/control/execute";
import type { DeviceProfileEntry } from "./device-profile-library";
import * as states from "./device-states";
import { battery, controls, inverterWithFloats, inverterWithScales, lithiumIonBank, nameplate, together } from "./sunspec-models";

export interface SunspecProfileEntry extends Omit<DeviceProfileEntry, "deviceType"> {
  deviceType: DeviceProfileEntry["deviceType"] | "meter";
  /** Nothing is written until the profile has been verified with a device. */
  controllable?: ControllableMap;
}

const INVERTER_STATES = { statusCode: states.SUNSPEC_STATE, vendorStatusCode: states.NUMBERS_ONLY, eventFlags1: states.SUNSPEC_EVENTS };
const BATTERY_STATES = {
  bmsStatusCode: states.SUNSPEC_BATTERY_STATE,
  chargeStatusCode: states.SUNSPEC_CHARGE_STATE,
  controlMode: states.SUNSPEC_CONTROL_MODE,
  inverterRequestCode: states.SUNSPEC_REQUEST,
  eventFlags1: states.SUNSPEC_BATTERY_EVENTS,
  vendorEventFlags1: states.NUMBERS_ONLY,
};

/** Model 123 at `at`: the power limit in hundredths of a percent, which is what
 *  nearly every maker has; the scale can be seen when reading the device. */
const limitAt = (at: number): ControllableMap => ({
  activePowerLimitPct: {
    address: at + 5,
    fc: 6,
    min: 0,
    max: 100,
    scale: 100,
    unit: "%",
    description: "Power limit in percent of the rated power (SunSpec 123, WMaxLimPct). Counts in hundredths: check the scale factor at " + (at + 23) + " before the first use, and that the limit is enabled at " + (at + 9) + ".",
  },
});

const WHERE =
  "SunSpec over Modbus TCP or RTU, FC3, values high word first. Unit id by device (1 on most, 3 and 126 on some). The addresses hold for devices with \"SunS\" at 40000 and a common model of 66 registers; with one of 65 everything is one lower, and some devices have their models at 50000 or 0.";

export const SUNSPEC_PROFILES: SunspecProfileEntry[] = [
  {
    model: "sunspec-common",
    label: "SunSpec: is it there, and where",
    brand: "SunSpec",
    deviceType: "inverter",
    protocol: "tcp",
    source: "vendor",
    sourceUrl: "https://sunspec.org/sunspec-modbus-specifications/",
    notes: `${WHERE} This profile only reads the marker and the header of model 1, to find out whether a device follows SunSpec. Maker, model and serial number are texts at 40004 to 40067 and are not read.`,
    registerMap: [
      { key: "sunspecMarkerHi", label: 'Marker, first half (21365 = "Su")', address: 40000, functionCode: 3, type: "u16", scale: 1, unit: "", min: 0x5375, max: 0x5375 },
      { key: "sunspecMarkerLo", label: 'Marker, second half (28243 = "nS")', address: 40001, functionCode: 3, type: "u16", scale: 1, unit: "", min: 0x6e53, max: 0x6e53 },
      { key: "commonModelId", label: "Number of the model (1)", address: 40002, functionCode: 3, type: "u16", scale: 1, unit: "", min: 1, max: 1 },
      { key: "commonModelLength", label: "Registers of the common model (66 or 65)", address: 40003, functionCode: 3, type: "u16", scale: 1, unit: "" },
      { key: "nextModelAfter66", label: "Number of the next model, after 66 registers", address: 40070, functionCode: 3, type: "u16", scale: 1, unit: "" },
      { key: "nextModelAfter65", label: "Number of the next model, after 65 registers", address: 40069, functionCode: 3, type: "u16", scale: 1, unit: "" },
    ],
  },
  {
    model: "sunspec-inverter-103",
    label: "SunSpec inverter, models 101 to 103",
    brand: "SunSpec",
    deviceType: "inverter",
    protocol: "tcp",
    source: "vendor",
    sourceUrl: "https://sunspec.org/sunspec-modbus-specifications/",
    notes: `${WHERE} For inverters that give whole numbers with scale factors (101 single-phase, 102 split phase, 103 three-phase), then their nameplate (120) at 40122 and their controls (123) at 40150. Every value is worked out with the scale factor the device has at that moment.`,
    ...together(inverterWithScales(40070), nameplate(40122), controls(40150)),
    states: INVERTER_STATES,
    controllable: limitAt(40150),
  },
  {
    model: "sunspec-inverter-111",
    label: "SunSpec inverter, models 111 to 113 (floating point)",
    brand: "SunSpec",
    deviceType: "inverter",
    protocol: "tcp",
    source: "vendor",
    sourceUrl: "https://sunspec.org/sunspec-modbus-specifications/",
    notes: `${WHERE} For inverters that give floating point numbers (111 single-phase, 112 split phase, 113 three-phase), then their nameplate (120) at 40132 and their controls (123) at 40160. Inverters with several MPP trackers have the values of each in model 160, which is not read.`,
    ...together(inverterWithFloats(40070), nameplate(40132), controls(40160)),
    states: INVERTER_STATES,
    controllable: limitAt(40160),
  },
  {
    model: "sunspec-bess-802",
    label: "SunSpec battery, model 802",
    brand: "SunSpec",
    deviceType: "bess",
    protocol: "tcp",
    source: "vendor",
    sourceUrl: "https://github.com/sunspec/models",
    notes: `${WHERE} Model 802 is expected right after the common model, at 40070; with an inverter in front of it every address is higher. SunSpec does not say whether the current and the power of a battery are positive when it charges or when it discharges: that has to be found out with the device.`,
    sourceDocument: "SunSpec Energy Storage Models, document 12032, D4rev0 (TEST); github.com/sunspec/models model_802.json at 7abdf89",
    ...battery(40070),
    states: BATTERY_STATES,
  },
  {
    model: "sunspec-bess-803",
    label: "SunSpec lithium-ion battery, models 802 and 803",
    brand: "SunSpec",
    deviceType: "bess",
    protocol: "tcp",
    source: "vendor",
    sourceUrl: "https://github.com/sunspec/models",
    notes: `${WHERE} Model 802 is expected right after the common model, at 40070, and model 803 after it, at 40134; with an inverter in front of them every address is higher. The values of single strings are not read: where they are depends on the version of the model. SunSpec does not say whether the current and the power of a battery are positive when it charges or when it discharges: that has to be found out with the device.`,
    sourceDocument: "SunSpec Energy Storage Models, document 12032, D4rev0 (TEST); github.com/sunspec/models model_802.json and model_803.json at 7abdf89",
    ...together(battery(40070), lithiumIonBank(40134)),
    states: BATTERY_STATES,
  },
];
