// What devices say about themselves. A state to which their profile gives a
// level (contracts/profiles.ts) is a fault, and raises an alarm without anybody
// having made a rule about it.
//
// An alarm is raised once for each time a device gets into such a state, and is
// over when the device no longer says it. One that a person has closed does not
// come back while the device goes on saying the same. So the faults in which
// devices are have to be remembered, in device_faults: measurements are balanced
// over the replicas, and each sees only a part of them.
import { and, eq, isNotNull, isNull, like } from "drizzle-orm";
import { deviceFaultText } from "@contracts/alarm-texts";
import { METRIC_NAMES } from "@contracts/metric-names";
import { statesIn, type Level, type StateNow } from "@contracts/profiles";
import { alarms, deviceFaults } from "@db/schema";
import type { Meter } from "@db/schema";
import type { Profile } from "../ingest/fleet";
import { Kept } from "../lib/kept";
import { getDb } from "../queries/connection";
import { isDuplicateKey } from "../queries/errors";
import { thisSecond } from "../queries/time";
import { announce } from "./announce";
import { maintenanceAt, placeOf } from "./quiet";
import { closeAlarms, isOpen } from "./system";

const FAULTS_KEPT_MS = 5_000;

interface Fault extends StateNow {
  level: Level;
  /** What is read: "faultCode". */
  key: string;
  bit: boolean;
}

/** As it is called in the alarm: "faultCode.2032". */
const nameOf = (key: string, code: number): string => `${key}.${code}`;
const keyOf = (name: string): string => name.slice(0, name.lastIndexOf("."));

/** One replica's view. The application has one, a test may have two to play two
 *  replicas. */
export class FaultWatch {
  private readonly known = new Kept("the faults of the devices", FAULTS_KEPT_MS, () => this.read());
  /** Changed here while the table was being read: what was read may be older. */
  private changed: Array<[meterId: number, name: string, there: boolean]> = [];
  /** Being judged. When the database is slow to answer, values do not queue up:
   *  one of the next is judged. */
  private judging = new Set<number>();

  /** Judge the new values of a device, measured `at`: then an alarm begins, or is
   *  over. Throws when that could not be done. */
  async check(meter: Meter, profile: Profile | undefined, values: Record<string, number>, at = Date.now()): Promise<void> {
    const states = profile?.states ?? {};
    const faults = new Map<string, Fault>();
    for (const [key, def] of Object.entries(states)) {
      if (values[key] === undefined) continue;
      for (const { level, ...state } of statesIn(def, values[key])) {
        if (level) faults.set(nameOf(key, state.code), { ...state, level, key, bit: def.bits === true });
      }
    }
    const before = (await this.known.get()).get(meter.id) ?? new Set<string>();
    const begun = [...faults].filter(([name]) => !before.has(name));
    // What the device has not said this time may still be so. What its profile
    // does not know any more will never be said again.
    const ended = [...before].filter((name) => !faults.has(name) && (keyOf(name) in values || !(keyOf(name) in states)));
    if (begun.length + ended.length === 0 || this.judging.has(meter.id)) return;
    this.judging.add(meter.id);
    try {
      for (const name of ended) await this.over(meter.id, name, at);
      for (const [name, fault] of begun) await this.raise(meter, profile!, name, fault, at);
    } finally {
      this.judging.delete(meter.id);
    }
  }

  private async read(): Promise<Map<number, Set<string>>> {
    this.changed = [];
    const db = getDb();
    const [stored, open] = await Promise.all([
      db.select({ meterId: deviceFaults.meterId, name: deviceFaults.metric }).from(deviceFaults),
      // An open alarm is a fault that is known, whatever the table says.
      db
        .select({ meterId: alarms.meterId, name: alarms.metric })
        .from(alarms)
        .where(and(isOpen, isNull(alarms.ruleId), isNotNull(alarms.meterId), like(alarms.metric, "%.%"))),
    ]);
    const known = new Map<number, Set<string>>();
    for (const f of [...stored, ...open]) this.put(known, f.meterId!, f.name, true);
    for (const change of this.changed) this.put(known, ...change);
    return known;
  }

  private put(known: Map<number, Set<string>>, meterId: number, name: string, there: boolean): void {
    const faults = known.get(meterId) ?? new Set();
    if (there) known.set(meterId, faults.add(name));
    else if (faults.delete(name) && faults.size === 0) known.delete(meterId);
  }

  private async know(meterId: number, name: string, there: boolean): Promise<void> {
    this.changed.push([meterId, name, there]);
    this.put(await this.known.get(), meterId, name, there);
  }

  private async raise(meter: Meter, profile: Profile, name: string, { key, code, text, level, bit }: Fault, at: number): Promise<void> {
    const now = Date.now();
    // Not during planned work. Nothing is remembered then, so it is raised
    // afterwards if the device still says it.
    if (await maintenanceAt(await placeOf(meter), now)) return;
    const what = text ?? METRIC_NAMES[key] ?? profile.quantities.find((q) => q.key === key)?.label ?? key;
    let id: number | null = null;
    await getDb().transaction(async (tx) => {
      // Of all replicas that see it, one puts it down.
      const [first] = await tx.insert(deviceFaults).ignore().values({ meterId: meter.id, metric: name, since: thisSecond(now) });
      if (first.affectedRows !== 1) return;
      try {
        [{ id }] = await tx
          .insert(alarms)
          .values({
            meterId: meter.id,
            gatewayId: meter.gatewayId,
            metric: name,
            value: code,
            severity: level,
            message: deviceFaultText(what, code, bit).slice(0, 500),
            status: "active",
            triggeredAt: new Date(at),
          })
          .$returningId();
      } catch (err) {
        if (!isDuplicateKey(err)) throw err; // else: one is open already
      }
    });
    await this.know(meter.id, name, true);
    if (id !== null) await announce(id);
  }

  private async over(meterId: number, name: string, at: number): Promise<void> {
    // The alarm first: if this stops half-way, the next value ends it.
    await closeAlarms(and(isNull(alarms.ruleId), eq(alarms.meterId, meterId), eq(alarms.metric, name)), { at });
    await getDb()
      .delete(deviceFaults)
      .where(and(eq(deviceFaults.meterId, meterId), eq(deviceFaults.metric, name)));
    await this.know(meterId, name, false);
  }
}

export const faultWatch = new FaultWatch();
