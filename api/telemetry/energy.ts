// How much energy has passed, from what a counter showed.
//
// A counter only goes up, so the energy between two readings is the difference
// between them, however long they lie apart. Five things get in the way:
//
//   a wrong reading  far too low or too high, and the next is right again. It is
//                    left out: 1000, 0, 1001 is 1 kWh, not 1001.
//   another count    the same for longer: a device read under the wrong address.
//                    When the first count goes on, the difference goes on from
//                    there.
//   nothing shown    an inverter says zero all night. What it shows when it wakes
//                    up is not what it has produced in that minute.
//   a new start      the meter was replaced, or its memory was cleared. From
//                    there on only what the new count adds is known.
//   a gap            nobody read the counter for a while. How much has passed is
//                    known, but not when: it is spread evenly, and says so.
//
// Every report, chart and interface gets its energy from here, whichever
// database the readings are in.

import type { Energy } from "@contracts/energy-report";

export interface CounterReading {
  /** Epoch ms. */
  at: number;
  value: number;
}

/** What passed between two readings that follow each other. */
export interface Flow {
  from: number;
  to: number;
  kwh: number;
  /** The counter started anew in between: more may have passed than this. */
  restart: boolean;
}

interface Step extends CounterReading {
  /** Since the step before. */
  kwh: number;
  restart: boolean;
}

/** What was read for no longer than this, in between, is no count of its own. */
const SHORT_MS = 60 * 60_000;
/** Nothing that is measured here takes 200 MW. A counter that says so is another. */
const MOST_KW = 200_000;
/** From zero to the value it had before: faster than this, and ten times as fast
 *  as it goes on from there. */
const WAKES_KW = 100;

// ─── Which readings to believe ───────────────────────────────────────────────
// The explanation that takes the least: some readings are wrong, or the counter
// started anew. A few odd values are wrong; once there are enough of them, or
// they have gone on for long enough, they are the new count. The last few may
// therefore still wait for a verdict.
const NEW_START = 4;
/** What readings cost that are wrong: one each, and more when they go on. */
const WRONG_MS = 150_000;
const MOST_WRONG = 12;

interface Judged {
  credible: CounterReading[];
  undecided: CounterReading[];
}

function judge(readings: CounterReading[]): Judged {
  const n = readings.length;
  if (n === 0) return { credible: [], undecided: [] };
  /** If those after `i` and before `end` are wrong. */
  const wrong = (i: number, end: number) => (end - i < 2 ? 0 : Math.max(end - 1 - i, (readings[end - 1].at - readings[i + 1].at) / WRONG_MS));
  // The least that has to be explained if this reading is right, and the right
  // one before it.
  const cost = new Float64Array(n).fill(Infinity);
  const before = new Int32Array(n).fill(-1);
  cost[0] = 0;
  for (let i = 1; i < n; i++) {
    for (let j = i - 1; j >= 0 && wrong(j, i) <= MOST_WRONG; j--) {
      const c = cost[j] + wrong(j, i) + (readings[i].value < readings[j].value ? NEW_START : 0);
      if (c < cost[i]) {
        cost[i] = c;
        before[i] = j;
      }
    }
  }
  let last = n - 1;
  for (let i = n - 2; i >= 0 && wrong(i, n) <= MOST_WRONG; i--) {
    if (cost[i] + wrong(i, n) < cost[last] + wrong(last, n)) last = i;
  }
  const credible: CounterReading[] = [];
  for (let i = last; i >= 0; i = before[i]) credible.push(readings[i]);
  return { credible: credible.reverse(), undecided: readings.slice(last + 1) };
}

// ─── What passed between them ────────────────────────────────────────────────
function follow(credible: CounterReading[]): Step[] {
  const steps: Step[] = [];
  /** The last step of each count that was left for another. */
  const left: number[] = [];
  for (const [i, { at, value }] of credible.entries()) {
    const last = steps.at(-1);
    if (!last) {
      steps.push({ at, value, kwh: 0, restart: false });
      continue;
    }
    const from = countBefore(steps, left, { at, value });
    if (from >= 0) {
      // What another one has counted in between stays, if that is what it was.
      const between = steps.slice(from + 1);
      if (at - between[0].at <= SHORT_MS || !between.some((s, i) => i > 0 && s.kwh > 0)) steps.length = from + 1;
      else {
        between[0].kwh = 0;
        for (const s of between) s.restart = false;
      }
      while (left.length > 0 && left.at(-1)! >= from) left.pop();
      steps.push({ at, value, kwh: value - steps[from].value, restart: false });
    } else if (last.value === 0 && value > 0 && wakes(credible, i)) {
      // Is it still the count from before? Without one there is nothing to say.
      steps.push({ at, value, kwh: 0, restart: left.length > 0 });
    } else if (value === 0 && last.value > 0 && !credible.some((c, k) => k > i && c.value > 0)) {
      // Nothing is shown, and nothing yet tells whether it will count anew.
      left.push(steps.length - 1);
      steps.push({ at, value, kwh: 0, restart: false });
    } else if (value < last.value || tooFast(last, { at, value })) {
      left.push(steps.length - 1);
      steps.push({ at, value, kwh: 0, restart: true });
    } else {
      steps.push({ at, value, kwh: value - last.value, restart: false });
    }
  }
  return steps;
}

const perMs = (kwh: number, ms: number): number => kwh / Math.max(ms, 1000);
const kwBetween = (a: CounterReading, b: CounterReading): number => perMs(b.value - a.value, Math.max(b.at - a.at, 60_000)) * 3_600_000;
const tooFast = (a: CounterReading, b: CounterReading): boolean => kwBetween(a, b) > MOST_KW;

/** The reading before this one was zero. Does it show again what it had counted
 *  by then, or has it begun to count? */
function wakes(readings: CounterReading[], i: number): boolean {
  let end = i;
  while (end + 1 < readings.length && readings[end + 1].value >= readings[end].value) end++;
  const kw = kwBetween(readings[i - 1], readings[i]);
  return kw > WAKES_KW && kw > 10 * (end > i ? kwBetween(readings[i], readings[end]) : 0);
}

/** Does a count go on here that was left before? Its last step, or -1. */
function countBefore(steps: Step[], left: number[], { at, value }: CounterReading): number {
  const last = steps.at(-1)!;
  const rises = value >= last.value;
  if (rises && left.length === 0) return -1;
  const began = (left.at(-1) ?? -1) + 1;
  /** Much faster than the count that has been read since then. */
  const jumps = (kwh: number, ms: number, since: number) => perMs(kwh, ms) > 10 * perMs(last.value - steps[since].value, last.at - steps[since].at);
  // One that has started anew also gets to where another was left, in the end;
  // but in small steps, not in one jump.
  if (rises && !jumps(value - last.value, at - last.at, began)) return -1;
  const near = left.filter((i) => steps[i].value <= value && value - steps[i].value <= Math.abs(value - last.value) / 2);
  if (near.length > 0) return near.reduce((a, b) => (steps[b].value > steps[a].value ? b : a));
  if (rises) return -1;
  // Or this one had begun with a jump from just below, which was not noticed.
  let i = steps.length - 1;
  while (i >= began && steps[i].value > value) i--;
  if (i < began) return -1;
  const jump = steps[i + 1].value - steps[i].value;
  return jump >= last.value - steps[i + 1].value && jumps(jump, steps[i + 1].at - steps[i].at, i + 1) ? i : -1;
}

/** What passed between the readings of a counter, which are in order of time. */
export function flows(readings: CounterReading[]): Flow[] {
  const steps = follow(judge(readings).credible);
  return steps.slice(1).map((s, i) => ({ from: steps[i].at, to: s.at, kwh: s.kwh, restart: s.restart }));
}

const MOST_KEPT = 16;

/**
 * As few of the readings as say the same as all of them: the first and the
 * last, and both sides of everything that is not an ordinary step. What that was
 * shows only together with the readings before and after these, so nothing is
 * decided here except that a few odd ones among many are wrong.
 */
export function telling(readings: CounterReading[]): CounterReading[] {
  const { credible: r, undecided } = judge(readings);
  let risen = 0;
  for (let i = 1; i < r.length; i++) risen += Math.max(0, r[i].value - r[i - 1].value);
  const keep = new Set([0, r.length - 1]);
  for (let i = 1; i < r.length; i++) {
    const [a, b] = [r[i - 1], r[i]];
    if (b.value >= a.value && (b.value === a.value || (a.value > 0 && b.value - a.value <= risen / 2 && !tooFast(a, b)))) continue;
    keep.add(i - 1).add(i);
    if (b.value > a.value) continue;
    // Both counts have to be seen for as long as it takes to believe them: the
    // old one above where the new one began, the new one until it gets past the
    // old. Of a single reading it would be said that it was wrong.
    let over = i - 1;
    while (over > 0 && r[over - 1].value > b.value) over--;
    let under = i;
    while (under + 1 < r.length && r[under + 1].value < a.value) under++;
    keep.add(over).add(under);
    const enough = NEW_START * WRONG_MS;
    if (a.at - r[over].at < enough) for (let k = Math.max(over, i - NEW_START); k < i; k++) keep.add(k);
    if (r[under].at - b.at < enough) for (let k = i; k < Math.min(under, i + NEW_START); k++) keep.add(k);
  }
  const kept = r.filter((_, i) => keep.has(i)).map(({ at, value }) => ({ at, value }));
  const few = kept.length <= MOST_KEPT ? kept : [...kept.slice(0, MOST_KEPT / 2), ...kept.slice(-MOST_KEPT / 2)];
  return [...few, ...undecided];
}

/** Of a time that is measured, no more than this may be unknown … */
const UNCOVERED = 0.1;
/** … and no more of its energy may belong to the time next to it. */
const GUESSED = 0.02;

/** What is known about the energy of one time. */
export class Amount {
  private kwh = 0;
  private covered = 0;
  private known = false;
  private restart = false;
  private readonly guessed = { kwh: 0, ms: 0 };
  readonly from: number;
  readonly to: number;

  constructor(from: number, to: number) {
    this.from = from;
    this.to = to;
  }

  add(f: Flow): void {
    const start = Math.max(f.from, this.from);
    const end = Math.min(f.to, this.to);
    if (end < start || (end === start && f.to > f.from)) return;
    const ms = end - start;
    const kwh = f.to === f.from ? f.kwh : (f.kwh * ms) / (f.to - f.from);
    this.known = true;
    this.kwh += kwh;
    this.restart ||= f.restart;
    // Evenly spread over an edge: nothing much between two samples, a guess
    // when they lie far apart.
    if (f.kwh > 0 && (f.from < this.from || f.to > this.to) && f.to - f.from > (this.to - this.from) / 3) {
      this.guessed.kwh += kwh;
      this.guessed.ms += ms;
    } else {
      this.covered += ms;
    }
  }

  get energy(): Energy {
    if (!this.known) return { kwh: null, quality: "missing", restart: false };
    const covered = this.covered + (this.guessed.kwh <= GUESSED * this.kwh ? this.guessed.ms : 0);
    const whole = covered >= (this.to - this.from) * (1 - UNCOVERED);
    return { kwh: this.kwh, quality: whole && !this.restart ? "measured" : "estimated", restart: this.restart };
  }
}

/** Energy by the times between `edges`, which are in order. */
export function energyBetween(edges: number[], passed: Flow[]): Energy[] {
  const amounts = edges.slice(1).map((to, i) => new Amount(edges[i], to));
  let first = 0;
  for (const f of passed) {
    while (first < amounts.length && amounts[first].to <= f.from) first++;
    for (let i = first; i < amounts.length && amounts[i].from <= f.to; i++) amounts[i].add(f);
  }
  return amounts.map((a) => a.energy);
}
