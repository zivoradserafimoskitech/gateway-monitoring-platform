// Timezone helpers shared by both sides of the boundary.
//
// They live in contracts/ for the same reason COVERAGE_OK does: the server
// decides who is on duty when an alarm fires, and the browser draws the "on
// duty now" badge next to each shift. Two implementations of "what time is it
// there" is how a rota that reads correct on screen pages the wrong person at
// 03:00.
//
// IANA offsets come from Intl, which is DST-correct per day and does not rely
// on the database shipping timezone tables (TiDB does not).

export function isTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** To make one takes much longer than to use it, and there are as many as there
 *  are zones. */
const clocks = new Map<string, Intl.DateTimeFormat>();
function clockOf(tz: string): Intl.DateTimeFormat {
  let clock = clocks.get(tz);
  if (!clock) {
    clock = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      hour12: false,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    clocks.set(tz, clock);
  }
  return clock;
}

/** Offset (local − UTC) in ms at a given UTC instant. */
export function tzOffsetMs(tz: string, atUtc: Date): number {
  if (tz === "UTC") return 0;
  const parts: Record<string, string> = {};
  for (const p of clockOf(tz).formatToParts(atUtc)) parts[p.type] = p.value;
  const hour = Number(parts.hour) % 24;
  const asUtc = Date.UTC(
    Number(parts.year),
    Number(parts.month) - 1,
    Number(parts.day),
    hour,
    Number(parts.minute),
    Number(parts.second),
  );
  // round to whole minutes — some zones have historical sub-minute offsets
  return Math.round((asUtc - atUtc.getTime()) / 60_000) * 60_000;
}

/** Local weekday (0=Sunday) and minutes-from-midnight for an instant in a zone. */
export function localClock(tz: string, now: Date): { dow: number; min: number } {
  const local = new Date(now.getTime() + tzOffsetMs(tz, now));
  return { dow: local.getUTCDay(), min: local.getUTCHours() * 60 + local.getUTCMinutes() };
}

/** A time of day that comes back on some days of the week, in local minutes. */
export interface WeeklyWindow {
  /** Bit 0 = Sunday. */
  dayOfWeekMask: number;
  startMin: number;
  endMin: number;
}

/**
 * Is it that time? Equal start and end mean the whole day; a window that runs
 * past midnight belongs to the day on which it starts, so "Friday 22:00–06:00"
 * is over on Saturday morning.
 */
export function inWindow(w: WeeklyWindow, dow: number, min: number): boolean {
  const on = (day: number): boolean => ((w.dayOfWeekMask >> day) & 1) === 1;
  if (w.startMin === w.endMin) return on(dow);
  if (w.startMin < w.endMin) return on(dow) && min >= w.startMin && min < w.endMin;
  return min >= w.startMin ? on(dow) : min < w.endMin && on((dow + 6) % 7);
}

/**
 * The instants at which the clocks of a zone show a local time, given as if it
 * were UTC. Usually one; none for the hour skipped in spring, two for the one
 * that comes back in autumn.
 */
export function instantsOf(tz: string, localMs: number): number[] {
  const offsets = new Set([-1, 1].map((day) => tzOffsetMs(tz, new Date(localMs + day * 86_400_000))));
  return [...offsets]
    .map((offset) => localMs - offset)
    .filter((ms) => ms + tzOffsetMs(tz, new Date(ms)) === localMs)
    .sort((a, b) => a - b);
}

// ─── Days and months ─────────────────────────────────────────────────────────
// Dates are written "2026-12-27" and months "2026-12"; which instants they are
// depends on where.
const DAY_MS = 86_400_000;

/** One that there is in the calendar. */
export function isDate(text: string): boolean {
  const at = /^\d{4}-\d{2}-\d{2}$/.test(text) ? Date.parse(`${text}T00:00:00Z`) : NaN;
  return !Number.isNaN(at) && new Date(at).toISOString().startsWith(text);
}

/** The date that the calendar of a zone shows at an instant, in epoch ms. */
export const localDate = (tz: string, at: number): string => new Date(at + tzOffsetMs(tz, new Date(at))).toISOString().slice(0, 10);

export const addDays = (date: string, days: number): string => new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);

/** When a day begins, in epoch ms. Usually at midnight; where the clocks are put
 *  forward just then, there is none, and it begins an hour later. */
export function startOfDay(tz: string, date: string): number {
  const midnight = Date.parse(`${date}T00:00:00Z`);
  return instantsOf(tz, midnight)[0] ?? midnight - tzOffsetMs(tz, new Date(midnight - DAY_MS));
}

export interface Span {
  /** "2026-12-27" or "2026-12". */
  label: string;
  /** Epoch ms; the end is not included. */
  start: number;
  end: number;
}

/** The days, or months, from one date to another, both included. The first and
 *  the last month may not be whole. */
export function calendarSpans(tz: string, from: string, to: string, by: "day" | "month"): Span[] {
  const spans: Span[] = [];
  for (let date = from; date <= to; ) {
    const next = by === "day" ? addDays(date, 1) : addDays(`${date.slice(0, 7)}-28`, 4).slice(0, 8) + "01";
    spans.push({ label: by === "day" ? date : date.slice(0, 7), start: startOfDay(tz, date), end: startOfDay(tz, next > to ? addDays(to, 1) : next) });
    date = next;
  }
  return spans;
}
