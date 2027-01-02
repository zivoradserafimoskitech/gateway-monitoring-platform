// What the numbers mean with which devices say how they are, for the profiles
// of the library. In English; contracts/state-texts.mk.ts has every text in
// Macedonian.
//
// Sources, compared with each other: the model definitions of the SunSpec
// Alliance (github.com/sunspec/models), and the open integrations named in the
// profiles. Words are the same for all makers, so that "No grid" is one thing
// and not seven.
//
// A state with a level raises an alarm. Where a device has a complete list of
// its faults, they have the levels and its operating state has none: one fault
// is one alarm.
import type { Level, StateDef, StateText } from "@contracts/profiles";

const is = (code: number, text: string, level?: Level): StateText => ({ code, text, ...(level ? { level } : {}) });

const NO_FAULT = is(0, "No fault");

/** What the numbers mean is only in the maker's documents. When they change is
 *  worth knowing all the same. */
export const NUMBERS_ONLY: StateDef = { texts: [] };

// ─── SunSpec ─────────────────────────────────────────────────────────────────

/** `St` of the inverter models 101 to 113. */
export const SUNSPEC_STATE: StateDef = {
  texts: [
    is(1, "Off"),
    is(2, "Sleeping"),
    is(3, "Starting"),
    is(4, "Running"),
    is(5, "Running, power limited"),
    is(6, "Shutting down"),
    is(7, "Fault", "critical"),
    is(8, "Standby"),
  ],
};

/** `Evt1` of the inverter models 101 to 113. */
export const SUNSPEC_EVENTS: StateDef = {
  bits: true,
  texts: [
    is(0, "Ground fault", "critical"),
    is(1, "DC overvoltage", "critical"),
    is(2, "AC disconnect open", "warning"),
    is(3, "DC disconnect open", "warning"),
    is(4, "No grid", "warning"),
    is(5, "Cabinet open", "warning"),
    is(6, "Switched off by hand"),
    is(7, "Overtemperature", "critical"),
    is(8, "Grid overfrequency", "warning"),
    is(9, "Grid underfrequency", "warning"),
    is(10, "Grid overvoltage", "warning"),
    is(11, "Grid undervoltage", "warning"),
    is(12, "String fuse blown", "critical"),
    is(13, "Undertemperature", "warning"),
    is(14, "Memory fault", "critical"),
    is(15, "Hardware test failed", "critical"),
  ],
};

/** `State` of a battery, model 802. */
export const SUNSPEC_BATTERY_STATE: StateDef = {
  texts: [
    is(1, "Disconnected"),
    is(2, "Starting"),
    is(3, "Connected"),
    is(4, "Standby"),
    is(5, "Protecting its state of charge"),
    is(6, "Shutting down"),
    is(99, "Fault", "critical"),
  ],
};

/** `ChaSt`, models 124 and 802. */
export const SUNSPEC_CHARGE_STATE: StateDef = {
  texts: [is(1, "Off"), is(2, "Empty"), is(3, "Discharging"), is(4, "Charging"), is(5, "Full"), is(6, "Holding"), is(7, "Testing")],
};

/** `LocRemCtl`, model 802. */
export const SUNSPEC_CONTROL_MODE: StateDef = { texts: [is(0, "Remote control"), is(1, "Local control")] };

/** `ReqInvState`, model 802. */
export const SUNSPEC_REQUEST: StateDef = { texts: [is(0, "No request"), is(1, "Start requested"), is(2, "Stop requested")] };

/** `Evt1` of a battery, model 802. */
export const SUNSPEC_BATTERY_EVENTS: StateDef = {
  bits: true,
  texts: [
    is(0, "Internal communication fault", "warning"),
    is(1, "Overtemperature", "critical"),
    is(2, "Temperature high", "warning"),
    is(3, "Undertemperature", "critical"),
    is(4, "Temperature low", "warning"),
    is(5, "Charging current too high", "critical"),
    is(6, "Charging current high", "warning"),
    is(7, "Discharging current too high", "critical"),
    is(8, "Discharging current high", "warning"),
    is(9, "Battery overvoltage", "critical"),
    is(10, "Battery voltage high", "warning"),
    is(11, "Battery undervoltage", "critical"),
    is(12, "Battery voltage low", "warning"),
    is(13, "State of charge below the minimum", "critical"),
    is(14, "State of charge low", "warning"),
    is(15, "State of charge above the maximum", "critical"),
    is(16, "State of charge high", "warning"),
    is(17, "Voltages unbalanced", "warning"),
    is(18, "Temperatures too far apart", "critical"),
    is(19, "Temperatures far apart", "warning"),
    is(20, "Contactor fault", "critical"),
    is(21, "Fan fault", "warning"),
    is(22, "Ground fault", "critical"),
    is(23, "Door open", "warning"),
    is(24, "Currents unbalanced", "warning"),
    is(25, "Battery fault", "critical"),
    is(26, "Battery warning", "warning"),
    is(28, "Configuration fault", "critical"),
    is(29, "Configuration to be checked", "warning"),
  ],
};

// ─── Inverters ───────────────────────────────────────────────────────────────

export const HUAWEI_STATE: StateDef = {
  texts: [
    is(0x0000, "Standby: starting up"),
    is(0x0001, "Standby: measuring the insulation"),
    is(0x0002, "Standby: waiting for light"),
    is(0x0003, "Standby: checking the grid"),
    is(0x0100, "Starting"),
    is(0x0200, "Running"),
    is(0x0201, "Running, power limited"),
    is(0x0202, "Running, derated"),
    is(0x0203, "Running without the grid"),
    is(0x0300, "Stopped: fault"),
    is(0x0301, "Stopped by command"),
    is(0x0302, "Stopped: ground fault relay"),
    is(0x0303, "Stopped: communication lost"),
    is(0x0304, "Stopped: power limited"),
    is(0x0305, "Stopped: to be started by hand"),
    is(0x0306, "Stopped: DC switches open"),
    is(0x0307, "Stopped: rapid shutdown"),
    is(0x0308, "Stopped: too little input power"),
    is(0x030c, "Stopped: battery empty"),
    is(0x0401, "Running: power factor by active power"),
    is(0x0402, "Running: reactive power by voltage"),
    is(0x0403, "Running: power factor by voltage"),
    is(0x0404, "Running: controlled by dry contact"),
    is(0x0405, "Running: reactive power by active power"),
    is(0x0500, "Ready for a spot check"),
    is(0x0501, "Spot check"),
    is(0x0600, "Inspection"),
    is(0x0700, "Self-test of the arc detector"),
    is(0x0800, "Scanning the strings"),
    is(0x0900, "Testing the DC inputs"),
    is(0x0a00, "Charging without the grid"),
    is(0xa000, "Standby: no light"),
  ],
};

export const HUAWEI_FAULT: StateDef = {
  others: "warning",
  texts: [
    NO_FAULT,
    is(2001, "String voltage too high", "critical"),
    is(2002, "DC arc", "critical"),
    is(2003, "DC arc, to be cleared at the device", "critical"),
    is(2011, "String reversed", "critical"),
    is(2012, "Current flows back into a string", "warning"),
    is(2013, "String power abnormal", "warning"),
    is(2014, "String voltage to ground too high", "critical"),
    is(2015, "String lost", "warning"),
    is(2021, "Self-test of the arc detector failed", "critical"),
    is(2031, "Phase shorted to ground", "critical"),
    is(2032, "No grid", "warning"),
    is(2033, "Grid undervoltage", "warning"),
    is(2034, "Grid overvoltage", "warning"),
    is(2035, "Grid voltages unbalanced", "warning"),
    is(2036, "Grid overfrequency", "warning"),
    is(2037, "Grid underfrequency", "warning"),
    is(2038, "Grid frequency unstable", "warning"),
    is(2039, "Output overcurrent", "critical"),
    is(2040, "DC component in the output too high", "critical"),
    is(2051, "Leakage current too high", "critical"),
    is(2061, "Grounding abnormal", "critical"),
    is(2062, "Insulation resistance too low", "critical"),
    is(2063, "Overtemperature", "warning"),
    is(2064, "Device fault", "critical"),
    is(2065, "Update failed or versions do not match", "warning"),
    is(2066, "Licence expired", "warning"),
    is(2067, "Power collector fault", "critical"),
    is(2068, "Battery fault", "warning"),
    is(2069, "Battery reversed", "critical"),
    is(2070, "Islanding", "warning"),
    is(2071, "Islanding", "warning"),
    is(2072, "Grid overvoltage, transient", "warning"),
    is(2075, "Short circuit at a peripheral port", "warning"),
    is(2077, "Off-grid output overloaded", "critical"),
    is(2080, "Modules configured wrongly", "critical"),
    is(2081, "Optimizer fault", "warning"),
    is(2082, "Off-grid controller fault", "critical"),
    is(2085, "PID recovery abnormal", "warning"),
    is(2086, "External fan fault", "critical"),
    is(2087, "Internal fan fault", "critical"),
    is(2088, "DC protection fault", "critical"),
    is(2090, "Active power command abnormal", "warning"),
    is(2091, "Reactive power command abnormal", "warning"),
    is(2092, "Current transformer wired wrongly", "warning"),
    is(2093, "DC switch fault", "warning"),
    is(2094, "Battery can hardly discharge any more", "warning"),
    is(61440, "Monitoring unit fault", "warning"),
  ],
};

/** Of the hybrid inverters; the others have only some of them. */
export const SUNGROW_STATE: StateDef = {
  texts: [
    is(0x0000, "Running"),
    is(0x0001, "Stopped"),
    is(0x0002, "Switched off by hand"),
    is(0x0004, "Emergency stop", "warning"),
    is(0x0008, "Standby"),
    is(0x0010, "Standby: starting up"),
    is(0x0014, "Running in a microgrid"),
    is(0x0020, "Starting"),
    is(0x0040, "Running"),
    is(0x0041, "Charging without the grid"),
    is(0x0080, "Running, derated"),
    is(0x0100, "Fault", "critical"),
    is(0x0200, "Update failed", "warning"),
    is(0x0400, "Maintenance"),
    is(0x0800, "Running in forced mode"),
    is(0x1000, "Running without the grid"),
    is(0x1111, "Not set up"),
    is(0x1200, "Standby: starting up"),
    is(0x1300, "Switched off by hand"),
    is(0x1400, "Standby"),
    is(0x1500, "Emergency stop", "warning"),
    is(0x1600, "Starting"),
    is(0x1700, "Stopped: self-test of the arc detector", "warning"),
    is(0x1900, "Safe mode", "warning"),
    is(0x2000, "Running, control loop open"),
    is(0x2500, "Internal communication fault", "critical"),
    is(0x2501, "Restarting"),
    is(0x4000, "Controlled from outside"),
    is(0x4001, "Emergency charging", "warning"),
    is(0x8000, "Stopped"),
  ],
};

export const SMA_STATE: StateDef = {
  texts: [is(35, "Fault", "critical"), is(36, "Fault", "critical"), is(303, "Off"), is(307, "In order"), is(455, "Warning", "warning")],
};

/** The lower half of register 3000; the upper one says how it runs. */
export const GROWATT_STATE: StateDef = {
  texts: [is(0, "Waiting"), is(1, "Running"), is(2, "Running without the grid"), is(3, "Fault"), is(4, "Update of the firmware")],
};

export const GROWATT_FAULT: StateDef = {
  others: "warning",
  texts: [
    NO_FAULT,
    is(200, "DC arc", "critical"),
    is(201, "Leakage current too high", "critical"),
    is(202, "String voltage too high", "critical"),
    is(203, "Insulation resistance too low", "critical"),
    is(204, "String reversed", "critical"),
    is(300, "Grid voltage out of range", "warning"),
    is(301, "AC terminals reversed", "critical"),
    is(302, "No grid", "warning"),
    is(304, "Grid frequency out of range", "warning"),
    is(305, "Overload", "warning"),
    is(309, "Grid frequency changes too fast", "warning"),
    is(311, "Feed-in limitation failed", "critical"),
    is(401, "DC component in the output too high", "critical"),
    is(402, "DC component in the output too high", "critical"),
    is(403, "Output currents unbalanced", "critical"),
    is(404, "DC bus measured wrongly", "critical"),
    is(405, "Relay fault", "critical"),
    is(407, "Self-test failed", "critical"),
    is(408, "Overtemperature", "critical"),
    is(409, "DC bus voltage abnormal", "critical"),
    is(411, "Internal communication fault", "critical"),
    is(412, "Temperature sensor disconnected", "warning"),
    is(416, "Overcurrent", "critical"),
    is(420, "Leakage current monitor fault", "critical"),
    is(424, "Current waveform abnormal", "critical"),
    is(425, "Self-test of the arc detector failed", "critical"),
    is(426, "String current measured wrongly", "critical"),
    is(427, "Output current measured wrongly", "critical"),
    is(428, "Boost converter shorted", "critical"),
    is(429, "DC bus does not start", "critical"),
    is(600, "Off-grid output shorted", "critical"),
    is(601, "Off-grid DC bus voltage low", "critical"),
    is(602, "Off-grid voltage abnormal", "critical"),
    is(603, "Off-grid output does not start", "critical"),
    is(604, "Off-grid voltage abnormal", "critical"),
  ],
};

export const DEYE_STATE: StateDef = { texts: [is(0, "Standby"), is(1, "Checking"), is(2, "Running"), is(3, "Fault")] };

/** F01 to F32, registers 103 and 104. */
export const DEYE_FAULT: StateDef = {
  bits: true,
  others: "warning",
  texts: [
    is(12, "Operating mode changed"),
    is(17, "Output overcurrent", "critical"),
    is(19, "DC overcurrent", "critical"),
    is(22, "Leakage current too high", "critical"),
    is(23, "Insulation resistance too low", "critical"),
    is(25, "DC bus unbalanced", "critical"),
    is(28, "Link between the inverters lost", "warning"),
  ],
};

/** F33 to F64, registers 105 and 106. */
export const DEYE_FAULT_2: StateDef = {
  bits: true,
  others: "warning",
  texts: [
    is(2, "No grid", "warning"),
    is(9, "Grid undervoltage", "warning"),
    is(14, "Grid frequency out of range", "warning"),
    is(23, "DC bus undervoltage", "critical"),
    is(30, "DC arc", "critical"),
    is(31, "Overtemperature", "critical"),
  ],
};

export const SOLIS_STATE: StateDef = {
  // Whatever it has besides these is a fault.
  others: "warning",
  texts: [
    is(0, "Running"),
    is(1, "Running, control loop open"),
    is(2, "Waiting"),
    is(3, "Running"),
    is(4, "Running on the bypass"),
    is(5, "Synchronising with the grid"),
    is(6, "Running on the bypass"),
    is(7, "Standby"),
    is(8, "Running, derated"),
    is(10, "Checking"),
    is(12, "Being set up"),
    is(13, "Update of the firmware"),
    is(14, "Charging by schedule"),
    is(15, "Running"),
    is(16, "Discharging by schedule"),
    is(4096, "Stopped"),
    is(4100, "Running without the grid"),
    is(4111, "Islanding", "warning"),
    is(4112, "Grid overvoltage", "warning"),
    is(4113, "Grid undervoltage", "warning"),
    is(4114, "Grid overfrequency", "warning"),
    is(4115, "Grid underfrequency", "warning"),
    is(4116, "Grid impedance too high", "warning"),
    is(4117, "No grid", "warning"),
    is(4118, "Grid voltages unbalanced", "warning"),
    is(4119, "Grid frequency unstable", "warning"),
    is(4120, "Output overcurrent", "critical"),
    is(4121, "Current waveform abnormal", "critical"),
    is(4128, "String voltage too high", "critical"),
    is(4129, "DC bus overvoltage", "critical"),
    is(4130, "DC bus unbalanced", "critical"),
    is(4131, "DC bus undervoltage", "critical"),
    is(4132, "DC bus unbalanced", "critical"),
    is(4133, "DC overcurrent", "critical"),
    is(4134, "DC overcurrent", "critical"),
    is(4135, "Disturbance on the DC side", "warning"),
    is(4136, "String reversed", "critical"),
    is(4137, "Middle of the strings grounded", "critical"),
    is(4144, "Disturbance on the grid", "warning"),
    is(4145, "Internal fault", "critical"),
    is(4146, "Overtemperature", "critical"),
    is(4147, "Insulation resistance too low", "critical"),
    is(4148, "Leakage current too high", "critical"),
    is(4149, "Relay fault", "critical"),
    is(4150, "Internal fault", "critical"),
    is(4151, "DC component in the output too high", "critical"),
    is(4152, "Internal supply voltage low", "critical"),
    is(4153, "Leakage current monitor fault", "critical"),
    is(4154, "Undertemperature", "warning"),
    is(4160, "Self-test of the arc detector failed", "critical"),
    is(4161, "DC arc", "critical"),
    is(4162, "Memory fault", "critical"),
    is(4163, "Memory fault", "critical"),
    is(4164, "Internal fault", "critical"),
    is(4165, "Internal fault", "critical"),
    is(4166, "Disturbance on the grid", "warning"),
    is(4167, "Output current measured wrongly", "critical"),
    is(4168, "Output overcurrent", "critical"),
    is(4176, "Output overcurrent, transient", "critical"),
    is(4177, "Battery overvoltage", "critical"),
    is(4178, "Overcurrent", "critical"),
    is(4179, "Battery overvoltage", "critical"),
    is(4180, "Battery undervoltage", "critical"),
    is(4181, "Battery not connected", "warning"),
    is(4182, "Overvoltage at the bypass", "critical"),
    is(4183, "Bypass overloaded", "critical"),
    is(4184, "Self-test failed", "critical"),
    is(4192, "Battery is being charged by force"),
    is(4193, "Battery is being discharged by force"),
    is(8208, "Feed-in limitation failed", "critical"),
    is(8209, "Link to the meter lost", "warning"),
    is(8210, "Link to the battery lost", "critical"),
    is(8211, "Update of the battery's firmware"),
    is(8212, "Internal communication fault", "critical"),
    is(8213, "Battery fault", "critical"),
    is(8214, "Battery type set wrongly", "warning"),
    is(8215, "Battery fault", "critical"),
    is(8216, "Link to the grid operator's receiver lost", "warning"),
    is(8217, "Meter set wrongly", "warning"),
    is(8224, "Battery temperature too high", "critical"),
    is(8225, "Battery temperature too low", "warning"),
    is(61456, "Grid surge", "warning"),
    is(61457, "Fan fault", "warning"),
  ],
};

export const GOODWE_STATE: StateDef = {
  texts: [is(0, "Waiting"), is(1, "Running"), is(2, "Running without the grid"), is(3, "Fault"), is(4, "Update of the firmware"), is(5, "Checking")],
};

export const GOODWE_FAULT: StateDef = {
  bits: true,
  others: "warning",
  texts: [
    is(0, "Leakage current monitor fault", "critical"),
    is(1, "Output current measured wrongly", "critical"),
    is(3, "DC component measured wrongly", "critical"),
    is(4, "Leakage current measured wrongly", "critical"),
    is(6, "Leakage current monitor fault", "critical"),
    is(7, "Relay fault", "critical"),
    is(8, "Output current measured wrongly", "critical"),
    is(9, "No grid", "warning"),
    is(10, "Leakage current too high", "critical"),
    is(11, "DC bus overvoltage", "critical"),
    is(12, "Internal fan fault", "warning"),
    is(13, "Overtemperature", "critical"),
    is(14, "Grid phases wrong", "critical"),
    is(15, "String voltage too high", "critical"),
    is(16, "External fan fault", "warning"),
    is(17, "Grid voltage out of range", "warning"),
    is(18, "Insulation resistance too low", "critical"),
    is(19, "DC component in the output too high", "critical"),
    is(20, "Off-grid output overloaded", "warning"),
    is(22, "Grid frequency measured wrongly", "critical"),
    is(23, "Grid voltage measured wrongly", "critical"),
    is(25, "Relay fault", "critical"),
    is(27, "Grid phases wrong", "critical"),
    is(28, "Internal communication fault", "critical"),
    is(29, "Grid frequency out of range", "warning"),
    is(30, "Memory fault", "critical"),
    is(31, "Internal communication fault", "critical"),
  ],
};

/** Has eleven more registers with faults, so the state has levels as well. */
export const SOFAR_STATE: StateDef = {
  texts: [is(0, "Waiting"), is(1, "Checking"), is(2, "Running"), is(3, "Fault", "critical"), is(4, "Fault, to be cleared by a technician", "critical")],
};

export const SOFAR_FAULT: StateDef = {
  bits: true,
  others: "warning",
  texts: [
    is(0, "Grid overvoltage", "warning"),
    is(1, "Grid undervoltage", "warning"),
    is(2, "Grid overfrequency", "warning"),
    is(3, "Grid underfrequency", "warning"),
    is(4, "Leakage current too high", "critical"),
    is(5, "Ride-through of overvoltage failed", "warning"),
    is(6, "Ride-through of undervoltage failed", "warning"),
    is(7, "Islanding", "warning"),
    is(8, "Grid overvoltage, transient", "warning"),
    is(9, "Grid overvoltage, transient", "warning"),
    is(10, "Grid voltage out of range", "warning"),
    is(11, "Output voltage abnormal", "critical"),
    is(12, "Feed-in limitation failed", "critical"),
  ],
};

export const CHINT_FAULT: StateDef = {
  bits: true,
  others: "warning",
  texts: [
    is(0, "DC component in the output too high", "critical"),
    is(1, "Relay fault", "critical"),
    is(2, "Stopped by command"),
    is(3, "Overtemperature", "critical"),
    is(4, "Leakage current monitor fault", "critical"),
    is(5, "String reversed", "critical"),
    is(6, "Set up for another kind of system", "critical"),
    is(7, "Fan fault", "warning"),
    is(8, "DC bus unbalanced", "critical"),
    is(9, "DC bus overvoltage", "critical"),
    is(10, "Internal communication fault", "critical"),
    is(12, "Memory fault", "critical"),
    is(14, "Device fault", "critical"),
    is(15, "Boost converter fault", "critical"),
  ],
};

export const SOLPLANET_STATE: StateDef = { texts: [is(0, "Waiting"), is(1, "Running"), is(2, "Fault"), is(4, "Checking")] };
/** The maker's own numbers, in a document that is not public. */
export const SOLPLANET_FAULT: StateDef = { others: "warning", texts: [NO_FAULT] };

// ─── Batteries ───────────────────────────────────────────────────────────────

export const VICTRON_STATE: StateDef = { texts: [is(0, "Idle"), is(1, "Charging"), is(2, "Discharging")] };

export const BYD_FAULT: StateDef = {
  bits: true,
  others: "critical",
  texts: [
    is(0, "Cells too hot to be charged", "critical"),
    is(1, "Cells too cold to be charged", "warning"),
    is(2, "Discharging current too high", "critical"),
    is(3, "Charging current too high", "critical"),
    is(4, "Main circuit fault", "critical"),
    is(5, "Short circuit", "critical"),
    is(6, "Cells unbalanced", "warning"),
    is(7, "Current sensor fault", "critical"),
    is(8, "Battery overvoltage", "critical"),
    is(9, "Battery undervoltage", "critical"),
    is(10, "Cell overvoltage", "critical"),
    is(11, "Cell undervoltage", "critical"),
    is(12, "Voltage sensor fault", "critical"),
    is(13, "Temperature sensor fault", "critical"),
    is(14, "Cells too hot to be discharged", "critical"),
    is(15, "Cells too cold to be discharged", "warning"),
  ],
};

/** Of the whole stack and of every string. */
export const ESMU_STATE: StateDef = {
  texts: [
    is(0, "Starting"),
    is(1, "Charging"),
    is(2, "Discharging"),
    is(3, "Ready"),
    is(4, "Maintenance of a string"),
    // As it is when the battery is full, or empty.
    is(5, "Charging not allowed"),
    is(6, "Discharging not allowed"),
    is(7, "Charging and discharging not allowed", "warning"),
    is(8, "Fault", "critical"),
    is(9, "Recovering from a fault"),
    is(10, "Testing"),
    is(11, "Shutting down"),
    is(12, "Off"),
  ],
};
export const ESMU_DIRECTION: StateDef = { texts: [is(0, "Idle"), is(1, "Discharging"), is(2, "Charging")] };
export const BREAKER: StateDef = { texts: [is(0, "Open"), is(1, "Closed")] };
export const LINK_TO_INVERTER: StateDef = { texts: [is(0, "In order"), is(1, "Link to the inverter lost", "critical")] };
export const LINK_TO_EMS: StateDef = { texts: [is(0, "In order"), is(1, "Link to the energy management lost", "warning")] };
export const DIGITAL_INPUT: StateDef = { texts: [is(0, "No signal"), is(1, "Signal")] };
