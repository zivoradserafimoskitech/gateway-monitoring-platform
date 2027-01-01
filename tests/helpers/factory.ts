// A site with the sun on its roof, a battery and a meter at the grid, of which
// it is known what it did in every quarter of an hour.
import { startOfDay, tzOffsetMs } from "@contracts/tz";
import type { Sample } from "../../api/telemetry/summary";

const QUARTER_MS = 900_000;

/** What flows in the quarter that begins at this hour of the day, in kW. */
export interface Course {
  load: (hour: number) => number;
  sun: (hour: number) => number;
  /** Positive when it gives. */
  battery: (hour: number) => number;
}

export const WORKDAY: Course = {
  load: (h) => (h === 7.25 ? 75 : 60),
  sun: (h) => (h >= 10 && h < 14 ? 100 : 0),
  battery: (h) => (h >= 12 && h < 14 ? -50 : h >= 18 && h < 20 ? 45 : 0),
};

export interface Ids {
  grid: number;
  inverter: number;
  battery: number;
}

/** A sample every five minutes of these days, and one when they are over. */
export function samplesOf(ids: Ids, course: Course, tz: string, from: string, to: string): Sample[] {
  const [start, end] = [startOfDay(tz, from), startOfDay(tz, to)];
  const count = { import: 120_000, export: 3_000, total: 50_000, charged: 800, discharged: 700 };
  const rows: Record<keyof Ids, Sample[]> = { grid: [], inverter: [], battery: [] };
  for (let at = start; at <= end; at += QUARTER_MS / 3) {
    const local = at + tzOffsetMs(tz, new Date(at));
    const hour = Math.floor((local % 86_400_000) / QUARTER_MS) / 4;
    const [load, sun, battery] = [course.load(hour), course.sun(hour), course.battery(hour)];
    const grid = load - sun - battery;
    rows.grid.push({ meterId: ids.grid, at, values: { activePowerKw: grid, powerFactor: 0.9, energyImportKwh: count.import, energyExportKwh: count.export } });
    rows.inverter.push({ meterId: ids.inverter, at, values: { activePowerKw: sun, energyTotalKwh: count.total } });
    rows.battery.push({
      meterId: ids.battery, at, values: { batteryPowerKw: battery, socPercent: 50, chargeEnergyTotalKwh: count.charged, dischargeEnergyTotalKwh: count.discharged },
    });
    count.import += Math.max(0, grid) / 12;
    count.export += Math.max(0, -grid) / 12;
    count.total += sun / 12;
    count.charged += Math.max(0, -battery) / 12;
    count.discharged += Math.max(0, battery) / 12;
  }
  return Object.values(rows).flat();
}
