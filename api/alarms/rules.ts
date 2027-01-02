// The rules people have made about measurements: is a value out of its limits,
// for long enough, and is it back.
//
// An alarm is raised once for each time this happens. One that a person has
// closed does not come back while the value stays where it is; it takes a new
// breach. So what is out of its limits is remembered, in alarm_breach_state:
// measurements are balanced over the replicas, and each sees only a part of
// them. The table decides whenever something changes. In between a copy of it
// is enough, and a value that is all right costs nothing but a comparison.
import { and, eq, isNotNull, isNull, sql } from "drizzle-orm";
import { ruleAlarmText } from "@contracts/alarm-texts";
import { METRIC_NAMES, metricUnit } from "@contracts/metric-names";
import type { Quantity } from "@contracts/profiles";
import { alarmBreachState, alarmRules, alarms } from "@db/schema";
import type { AlarmRule, Meter } from "@db/schema";
import { Kept } from "../lib/kept";
import { getDb } from "../queries/connection";
import { isDuplicateKey } from "../queries/errors";
import { thisSecond } from "../queries/time";
import { getTelemetryStore } from "../telemetry";
import { announce } from "./announce";
import { alarmTransition, type BreachRecord } from "./hysteresis";
import { maintenanceAt, placeOf } from "./quiet";
import { confirmStuck, stuckStep, type StuckRecord } from "./stuck";
import { closeAlarms, isOpen } from "./system";

const RULES_KEPT_MS = 30_000;
const BREACHES_KEPT_MS = 5_000;

const NO_BREACH: BreachRecord = { breached: false, since: null, raisedAt: null };

/** What there is to know about values besides themselves. */
interface About {
  /** Of the device's profile: the names of what the platform does not know. */
  quantities?: Quantity[];
  /** When they were measured, epoch ms: then an alarm begins, or is over. */
  at?: number;
}

interface Rules {
  everybody: AlarmRule[];
  ofOrg: Map<number, AlarmRule[]>;
  ofMeter: Map<number, AlarmRule[]>;
}

const push = (map: Map<number, AlarmRule[]>, id: number, rule: AlarmRule): void => void map.set(id, [...(map.get(id) ?? []), rule]);
const keyOf = (ruleId: number, meterId: number): string => `${ruleId}:${meterId}`;

/** One replica's view of the rules. The application has one, a test may have
 *  two to play two replicas. */
export class RuleWatch {
  private readonly rules = new Kept("the alarm rules", RULES_KEPT_MS, () => this.readRules());
  private readonly breaches = new Kept("what is out of its limits", BREACHES_KEPT_MS, () => this.readBreaches());
  /** Changed here while the table was being read: what was read may be older. */
  private changed = new Map<string, BreachRecord | null>();
  /** How long each value has stood still, for the rules about that. */
  private runs = new Map<string, StuckRecord>();
  /** When a breach began that could not be written down yet. */
  private begun = new Map<string, number>();
  /** Being judged. When the database is slow to answer, values do not queue up:
   *  one of the next is judged. */
  private judging = new Set<string>();

  /** Judge the new values of a device. Throws when a rule could not be judged;
   *  the others have been. */
  async check(meter: Meter, values: Record<string, number>, { quantities = [], at = Date.now() }: About = {}): Promise<void> {
    const { everybody, ofOrg, ofMeter } = await this.rules.get();
    const own = meter.orgId === null ? [] : (ofOrg.get(meter.orgId) ?? []);
    const failed: unknown[] = [];
    for (const rule of [...everybody, ...own, ...(ofMeter.get(meter.id) ?? [])]) {
      // A device that has changed hands is none of the rule's business any more.
      if (rule.orgId !== null && rule.orgId !== meter.orgId) continue;
      const value = values[rule.metric];
      const key = keyOf(rule.id, meter.id);
      if (value === undefined || !Number.isFinite(value) || this.judging.has(key)) continue;
      this.judging.add(key);
      try {
        await this.judge(rule, meter, value, { quantities, at });
      } catch (err) {
        failed.push(err);
      } finally {
        this.judging.delete(key);
      }
    }
    if (failed.length > 0) throw failed[0];
  }

  /** After a change to the rules here; other replicas notice within 30 s. */
  forgetRules(): void {
    this.rules.forget();
    this.runs.clear();
    this.begun.clear();
  }

  /** What is open or remembered because of a rule goes with it. */
  async forgetRule(ruleId: number, by: number | null): Promise<void> {
    this.forgetRules();
    await closeAlarms(eq(alarms.ruleId, ruleId), { by });
    await getDb().delete(alarmBreachState).where(eq(alarmBreachState.ruleId, ruleId));
    this.breaches.forget();
  }

  private async readRules(): Promise<Rules> {
    const rules: Rules = { everybody: [], ofOrg: new Map(), ofMeter: new Map() };
    for (const rule of await getDb().select().from(alarmRules).where(eq(alarmRules.enabled, true))) {
      if (rule.meterId !== null) push(rules.ofMeter, rule.meterId, rule);
      else if (rule.orgId !== null) push(rules.ofOrg, rule.orgId, rule);
      else rules.everybody.push(rule);
    }
    return rules;
  }

  private async readBreaches(): Promise<Map<string, BreachRecord>> {
    this.changed = new Map();
    const db = getDb();
    const [stored, open] = await Promise.all([
      db.select().from(alarmBreachState).where(eq(alarmBreachState.breached, true)),
      db.select({ ruleId: alarms.ruleId, meterId: alarms.meterId, at: alarms.triggeredAt }).from(alarms).where(and(isOpen, isNotNull(alarms.ruleId), isNotNull(alarms.meterId))),
    ]);
    const known = new Map<string, BreachRecord>();
    // An open alarm is a breach that is known, whatever the table says.
    for (const a of open) known.set(keyOf(a.ruleId!, a.meterId!), { breached: true, since: a.at.getTime(), raisedAt: a.at.getTime() });
    for (const b of stored) {
      const key = keyOf(b.ruleId, b.meterId);
      known.set(key, { breached: true, since: b.since?.getTime() ?? null, raisedAt: b.raisedAt?.getTime() ?? known.get(key)?.raisedAt ?? null });
    }
    for (const [key, is] of this.changed) this.put(known, key, is);
    return known;
  }

  private put(known: Map<string, BreachRecord>, key: string, is: BreachRecord | null): void {
    if (is) known.set(key, is);
    else known.delete(key);
  }

  private async know(key: string, is: BreachRecord | null): Promise<void> {
    this.changed.set(key, is);
    this.put(await this.breaches.get(), key, is);
  }

  private async judge(rule: AlarmRule, meter: Meter, value: number, about: Required<About>): Promise<void> {
    const key = keyOf(rule.id, meter.id);
    // How long something lasts goes by the clock of the platform.
    const now = Date.now();
    const known = (await this.breaches.get()).get(key);
    const breached =
      rule.operator === "stuck"
        ? await this.standsStill(rule, meter.id, value, known !== undefined && known.raisedAt !== null, now)
        : rule.operator === "gt"
          ? value > rule.threshold
          : value < rule.threshold;
    if (breached === null) return; // not to be found out just now
    if (!breached) {
      this.begun.delete(key);
      if (known) await this.over(rule, meter.id, about.at);
      return;
    }
    const is = known ?? (await this.begin(rule.id, meter.id, now));
    if (alarmTransition(is, true, now, rule.durationSec * 1000).action === "raise") await this.raise(rule, meter, value, about, is, now);
  }

  /** A breach that is new here. Another replica may have seen it before. */
  private async begin(ruleId: number, meterId: number, now: number): Promise<BreachRecord> {
    const db = getDb();
    const key = keyOf(ruleId, meterId);
    const began = this.begun.get(key) ?? now;
    this.begun.set(key, began);
    const at = sql.param(thisSecond(began), alarmBreachState.since);
    // `breached` last: the others ask for its value before this.
    await db.execute(sql`
      INSERT INTO alarm_breach_state (rule_id, meter_id, breached, since, raised_at) VALUES (${ruleId}, ${meterId}, 1, ${at}, NULL)
      ON DUPLICATE KEY UPDATE since = IF(breached, since, VALUES(since)), raised_at = IF(breached, raised_at, NULL), breached = 1`);
    const [row] = await db
      .select()
      .from(alarmBreachState)
      .where(and(eq(alarmBreachState.ruleId, ruleId), eq(alarmBreachState.meterId, meterId)))
      .limit(1);
    this.begun.delete(key);
    if (!row) return NO_BREACH; // and over again, says another replica
    const is = { breached: true, since: row.since?.getTime() ?? now, raisedAt: row.raisedAt?.getTime() ?? null };
    await this.know(key, is);
    return is;
  }

  private async raise(rule: AlarmRule, meter: Meter, value: number, { quantities, at }: Required<About>, is: BreachRecord, now: number): Promise<void> {
    // Not during planned work. It is still remembered, and raised afterwards if
    // it goes on.
    if (await maintenanceAt(await placeOf(meter), now)) return;
    const described = quantities.find((q) => q.key === rule.metric);
    const message = ruleAlarmText(
      {
        rule: rule.name,
        operator: rule.operator,
        threshold: rule.threshold,
        durationSec: rule.durationSec,
        metric: METRIC_NAMES[rule.metric] ?? described?.label ?? rule.metric,
        unit: metricUnit(rule.metric) || (described?.unit ?? ""),
      },
      value,
    ).slice(0, 500);
    let id: number | null = null;
    const claimed = await getDb().transaction(async (tx) => {
      const [asItIs] = await tx.select().from(alarmRules).where(eq(alarmRules.id, rule.id)).limit(1);
      const same = asItIs?.enabled && (["name", "operator", "threshold", "durationSec", "severity"] as const).every((k) => asItIs[k] === rule[k]);
      if (!same) {
        this.rules.forget(); // changed on another replica: the next value is judged by the new one
        return false;
      }
      const [claim] = await tx
        .update(alarmBreachState)
        .set({ raisedAt: new Date(now) })
        .where(
          and(eq(alarmBreachState.ruleId, rule.id), eq(alarmBreachState.meterId, meter.id), eq(alarmBreachState.breached, true), isNull(alarmBreachState.raisedAt)),
        );
      if (claim.affectedRows !== 1) {
        this.breaches.forget(); // raised, or over, on another replica
        return false;
      }
      try {
        [{ id }] = await tx
          .insert(alarms)
          .values({
            ruleId: rule.id,
            meterId: meter.id,
            gatewayId: meter.gatewayId,
            metric: rule.metric,
            value,
            threshold: rule.threshold,
            severity: rule.severity,
            message,
            status: "active",
            triggeredAt: new Date(at),
          })
          .$returningId();
      } catch (err) {
        if (!isDuplicateKey(err)) throw err; // else: one is open already
      }
      return true;
    });
    if (claimed) await this.know(keyOf(rule.id, meter.id), { ...is, raisedAt: now });
    if (id !== null) await announce(id);
  }

  private async over(rule: AlarmRule, meterId: number, at: number): Promise<void> {
    // The alarm first: if this stops half-way, the next value ends it.
    await closeAlarms(and(eq(alarms.ruleId, rule.id), eq(alarms.meterId, meterId)), { at });
    await getDb()
      .delete(alarmBreachState)
      .where(and(eq(alarmBreachState.ruleId, rule.id), eq(alarmBreachState.meterId, meterId)));
    await this.know(keyOf(rule.id, meterId), null);
  }

  /**
   * Has the value not moved for as long as the rule says? The device looks
   * healthy then and the value is within all limits, while it goes on into
   * control and into reports. null = the stored values could not be asked.
   */
  private async standsStill(rule: AlarmRule, meterId: number, value: number, raised: boolean, now: number): Promise<boolean | null> {
    const key = keyOf(rule.id, meterId);
    const windowMs = Math.max(0, rule.threshold) * 1000;
    const before = this.runs.get(key);
    const step = stuckStep(before, value, now, windowMs);
    this.runs.set(key, step.next);
    if (!raised && step.kind !== "suspect") return false;
    // Raised already: what this replica has seen of it is enough. If it has seen
    // nothing yet, having just started, the stored values know.
    if (raised && before) return step.kind !== "changed";
    try {
      const changedAt = await getTelemetryStore().lastChangeSince(meterId, rule.metric, value, new Date(now - windowMs));
      const { stuck, next } = confirmStuck(step.next, changedAt?.getTime() ?? null, now, windowMs);
      this.runs.set(key, next);
      return stuck;
    } catch (err) {
      // Neither raised nor ended because a query failed: the next value asks again.
      if (raised) this.runs.delete(key);
      console.warn(`[alarms] cannot tell whether ${rule.metric} of device ${meterId} stands still:`, err instanceof Error ? err.message : err);
      return null;
    }
  }
}

export const ruleWatch = new RuleWatch();
