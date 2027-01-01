// Where the axes of a chart have their marks: at round times, on this person's
// clock, and at round values.
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const STEPS = [5 * MINUTE, 10 * MINUTE, 15 * MINUTE, 30 * MINUTE, HOUR, 2 * HOUR, 3 * HOUR, 6 * HOUR, 12 * HOUR];
const DAYS = [1, 2, 7, 14];
const MOST = 10;

export interface TimeAxis {
  ticks: number[];
  /** What the marks are: times of a day, days or months. */
  by: "time" | "day" | "month";
}

export function timeAxis(from: number, to: number): TimeAxis {
  const ticks: number[] = [];
  const step = STEPS.find((s) => (to - from) / s <= MOST);
  const first = new Date(from);
  if (step !== undefined) {
    // From midnight on, so that the hours are round wherever one is.
    let at = new Date(first.getFullYear(), first.getMonth(), first.getDate()).getTime();
    for (at += Math.ceil((from - at) / step) * step; at <= to; at += step) ticks.push(at);
    return { ticks, by: "time" };
  }
  const days = DAYS.find((n) => (to - from) / (n * DAY) <= MOST);
  if (days !== undefined) {
    for (let i = 0; ; i += days) {
      const at = new Date(first.getFullYear(), first.getMonth(), first.getDate() + i).getTime();
      if (at > to) break;
      if (at >= from) ticks.push(at);
    }
    return { ticks, by: "day" };
  }
  const months = Math.ceil((to - from) / (30 * DAY) / MOST);
  for (let i = 0; ; i += months) {
    const at = new Date(first.getFullYear(), first.getMonth() + i, 1).getTime();
    if (at > to) break;
    if (at >= from) ticks.push(at);
  }
  return { ticks, by: "month" };
}

/** Of these, nothing at all is what the rest is seen against; of a voltage or a
 *  counter only the changes matter. */
const AGAINST_ZERO = new Set(["kW", "kvar", "kVA", "A", "%", "W/m²", "m/s"]);

/** Round values around all that there is, at most seven of them, and with how
 *  many decimals they are written. */
export function valueAxis(unit: string, values: number[]): { ticks: number[]; digits: number } {
  const all = AGAINST_ZERO.has(unit) || values.length === 0 ? [0, ...values] : values;
  const lowest = all.reduce((a, b) => Math.min(a, b));
  const highest = all.reduce((a, b) => Math.max(a, b));
  const margin = highest > lowest ? 0 : Math.abs(highest) / 100 || 1;
  const [low, high] = [lowest - margin, highest + margin];
  const atLeast = (high - low) / 5;
  const ten = 10 ** Math.floor(Math.log10(atLeast));
  const step = [1, 2, 2.5, 5, 10].map((n) => n * ten).find((s) => s >= atLeast * 0.999)!;
  // A hair beside a mark is on it.
  const first = Math.floor(low / step + 1e-6);
  const last = Math.ceil(high / step - 1e-6);
  return {
    ticks: Array.from({ length: last - first + 1 }, (_, i) => Number(((first + i) * step).toPrecision(12))),
    digits: (String(Number(step.toPrecision(3))).split(".")[1] ?? "").length,
  };
}

/** Between two points that lie further apart than this nothing was measured,
 *  and no line is drawn. A device that reports every quarter of an hour leaves
 *  no gaps when it does just that. */
export function longestStep(times: number[], stepMs: number): number {
  const apart = times.slice(1).map((t, i) => t - times[i]).sort((a, b) => a - b);
  return Math.max(3 * stepMs, 2.5 * (apart[Math.floor(apart.length / 2)] ?? 0));
}
