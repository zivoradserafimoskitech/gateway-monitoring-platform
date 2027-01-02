// The sentences alarms are raised with. They are stored in English, and said in
// the language of the reader (alarm-texts.mk.ts, server-texts.ts).
import type { ControlSource } from "./ems";

/** Without the digits that only come from storing a number: a register holding
 *  253.4 as float32 gives 253.39999389648438. */
export function readable(value: number, unit = ""): string {
  const short = Math.abs(value) >= 0.001 || value === 0 ? Number(value.toFixed(3)) : Number(value.toPrecision(2));
  return unit ? `${short} ${unit}` : String(short);
}

/** 45 s, 5 min, 2 h, 1 h 30 min. */
export function lasting(seconds: number): string {
  const s = Math.round(seconds);
  if (s < 60 || (s < 3600 && s % 60 !== 0 && s < 120)) return `${s} s`;
  const minutes = Math.round(s / 60);
  const [h, min] = [Math.floor(minutes / 60), minutes % 60];
  return h === 0 ? `${min} min` : min === 0 ? `${h} h` : `${h} h ${min} min`;
}

export interface RuleText {
  rule: string;
  operator: "gt" | "lt" | "stuck";
  threshold: number;
  durationSec: number;
  /** What is measured, as people call it. */
  metric: string;
  unit: string;
}

export function ruleAlarmText(r: RuleText, value: number): string {
  const is = `${r.rule}: ${r.metric} is ${readable(value, r.unit)}`;
  if (r.operator === "stuck") {
    return `${r.rule}: ${r.metric} has not changed from ${readable(value, r.unit)} for ${lasting(r.threshold)}`;
  }
  const beyond = `${r.operator === "gt" ? "above" : "below"} ${readable(r.threshold, r.unit)}`;
  return r.durationSec > 0 ? `${is}, ${beyond} for ${lasting(r.durationSec)}` : `${is}, ${beyond}`;
}

const SET_BY: Record<ControlSource, string> = {
  stop: "by the emergency stop",
  grid: "by the connection limit",
  peak: "by peak shaving",
  plan: "by the plan",
  schedule: "by the schedule",
  release: "to bring it back to rest",
};

/** A device that is not where the platform wants it. */
export const setpointAlarmText = (device: string, target: string, source: ControlSource, why: string): string =>
  `${device} does not take its setpoint of ${target} (${SET_BY[source]}): ${why}`;

/** More through the grid connection than was agreed. */
export function gridAlarmText(way: "import" | "export", overKw: number, limitKw: number, seconds: number): string {
  const [over, limit, time] = [readable(Number(overKw.toFixed(1)), "kW"), readable(limitKw, "kW"), lasting(seconds)];
  return way === "import"
    ? `The grid connection takes ${over} more than its limit of ${limit}, for ${time} now`
    : `The grid connection feeds in ${over} more than its limit of ${limit}, for ${time} now`;
}

/** What a device says about itself. `what`: in the words of its profile. */
export const deviceFaultText = (what: string, code: number, bit: boolean): string => `The device reports: ${what} (${bit ? "bit" : "code"} ${code})`;

export const deviceOfflineText = (name: string): string => `Device ${name} stopped reporting`;

/** One alarm for a gateway and all that is behind it. */
export function gatewayOfflineText(name: string, uid: string, devices: number): string {
  const behind = devices === 0 ? "" : devices === 1 ? ", and its device with it" : `, and its ${devices} devices with it`;
  return `Gateway ${name} (${uid}) stopped reporting${behind}`;
}
