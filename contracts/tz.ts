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

/** Offset (local − UTC) in ms at a given UTC instant. */
export function tzOffsetMs(tz: string, atUtc: Date): number {
  if (tz === "UTC") return 0;
  const dtf = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    hour12: false,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
  const parts: Record<string, string> = {};
  for (const p of dtf.formatToParts(atUtc)) parts[p.type] = p.value;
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
