// When was it measured?
//
// A gateway that could not send for a while sends what it has kept later, with
// the time it is from. But its clock may be wrong, or show the time of another
// zone. What has waited gets less and less late while the gateway catches up;
// messages that are all equally late have not waited, their clock is behind.
// So the error of a clock is what several messages in a row have in common, and
// until it is known, a message is from when it arrives.
const STEADY_MS = 5 * 60_000;
const STEADY_TIMES = 3;
/** Equally late, give or take the way through a mobile network. */
const ABOUT_MS = 10_000;
/** Late as every message is. */
const ON_ITS_WAY_MS = 2_000;
/** What is said to be older has a wrong clock. */
const OLDEST_MS = 31 * 86_400_000;
const FROM = Date.UTC(2000, 0);
const UNTIL = Date.UTC(2100, 0);

const TEXT = /^(\d{4})[-/](\d\d?)[-/](\d\d?)[T ](\d\d?):(\d\d)(?::(\d\d)(?:[.,](\d{1,3})\d*)?)?\s*(Z|[+-]\d\d:?\d\d)?$/i;

/** Epoch ms of a time as gateways write it: seconds or milliseconds since 1970,
 *  or a date. Without a zone it is taken for UTC, and if it is not, that is an
 *  error of the clock like any other. Null when it is no time. */
export function timeFrom(v: unknown): number | null {
  const plausible = (ms: number): number | null => (ms >= FROM && ms < UNTIL ? Math.round(ms) : null);
  if (typeof v === "number") return plausible(v < 1e11 ? v * 1000 : v);
  if (typeof v !== "string") return null;
  const text = v.trim();
  if (/^\d{9,13}(\.\d+)?$/.test(text)) return timeFrom(Number(text));
  const m = TEXT.exec(text);
  if (!m) return null;
  const [year, month, day, hour, minute, second] = m.slice(1, 7).map((x) => Number(x ?? 0));
  const utc = Date.UTC(year, month - 1, day, hour, minute, second, Number((m[7] ?? "0").padEnd(3, "0")));
  const [, sign, hours, minutes] = /^([+-])(\d\d):?(\d\d)$/.exec(m[8] ?? "") ?? [];
  return plausible(sign ? utc - Number(`${sign}1`) * (Number(hours) * 60 + Number(minutes)) * 60_000 : utc);
}

interface Run {
  since: number;
  times: number;
  low: number;
  high: number;
}

/** The clock of one gateway. */
export class Clock {
  /** By how much it is behind, in ms; negative = ahead. Null: not known. */
  behind: number | null;
  /** Messages that are equally late. */
  private late: Run | null = null;
  /** Messages with one and the same time: the clock stands still. */
  private still: Run | null = null;

  constructor(behind: number | null) {
    this.behind = behind;
  }

  /** A message that says it was sent at `sent` has come. */
  heard(sent: number, arrived: number): void {
    const steady = (run: Run) => run.times >= STEADY_TIMES && arrived - run.since >= STEADY_MS;
    this.still = this.longer(this.still, sent, arrived, 0);
    this.late = this.longer(this.late, arrived - sent, arrived, ABOUT_MS);
    if (steady(this.still)) {
      this.behind = null;
    } else if (steady(this.late)) {
      const behind = Math.abs(this.late.low) < ON_ITS_WAY_MS ? 0 : this.late.low;
      if (this.behind === null || Math.abs(behind - this.behind) >= 1_000) this.behind = behind;
      this.late = null; // from here on anew, to follow one that drifts
    }
  }

  private longer(run: Run | null, value: number, arrived: number, within: number): Run {
    const low = Math.min(run?.low ?? value, value);
    const high = Math.max(run?.high ?? value, value);
    return run && high - low <= within ? { since: run.since, times: run.times + 1, low, high } : { since: arrived, times: 1, low: value, high: value };
  }

  /** What the device says is the time `said`, as the platform counts it. */
  at(said: number | null, arrived: number): number {
    if (said === null || this.behind === null) return arrived;
    const at = said + this.behind;
    return at > arrived || at < arrived - OLDEST_MS ? arrived : at;
  }
}
