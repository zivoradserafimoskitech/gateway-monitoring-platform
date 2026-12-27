// Alarms, what becomes of them, and the rules that raise them.
import { z } from "zod";
import { and, desc, eq, sql } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import { alarmRules, alarmSuppressions, alarms, gateways, meters, orgs } from "@db/schema";
import type { AlarmRule } from "@db/schema";
import { announceAcknowledged } from "../alarms/announce";
import { locateAlarm, locatedAlarms, visibleAlarms, type LocatedAlarm } from "../alarms/located";
import { ruleWatch } from "../alarms/rules";
import { closeAlarms } from "../alarms/system";
import { assertMayChange, assertOrgWrite, mayChange, meterOrg, ownerOrShared, ownOrShared, type Caller } from "../lib/org-scope";
import { authed, createRouter, engineer, operator } from "../middleware";
import { getDb } from "../queries/connection";

const id = z.object({ id: z.number() });

async function alarmFor(user: Caller | null, alarmId: number): Promise<LocatedAlarm> {
  const a = await locateAlarm(alarmId);
  assertOrgWrite(user, a?.orgId, "Alarm");
  return a!;
}

const alreadyOver = () => new TRPCError({ code: "CONFLICT", message: "This alarm is already over" });

async function ruleFor(user: Caller | null, ruleId: number): Promise<AlarmRule> {
  const [rule] = await getDb().select().from(alarmRules).where(eq(alarmRules.id, ruleId)).limit(1);
  assertMayChange(user, rule, "Alarm rule");
  return rule;
}

const DAY_S = 86_400;

const ruleInput = z.object({
  name: z.string().trim().min(1).max(255),
  operator: z.enum(["gt", "lt", "stuck"]),
  /** For "stuck": how many seconds without a change. */
  threshold: z.number(),
  severity: z.enum(["info", "warning", "critical"]).default("warning"),
  /** How long the value must stay out of its limit; 0 = the first one counts. */
  durationSec: z.number().int().min(0).max(DAY_S).default(0),
});

/** What a rule about standing still counts is in its threshold. */
function checked<T extends { operator: AlarmRule["operator"]; threshold: number; durationSec: number }>(rule: T): T {
  if (rule.operator !== "stuck") return rule;
  if (rule.threshold < 60 || rule.threshold > 7 * DAY_S) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "Give a time between one minute and seven days for a value that does not change" });
  }
  return { ...rule, durationSec: 0 };
}

export const alarmsRouter = createRouter({
  list: authed
    .input(
      z
        .object({
          status: z.enum(["active", "acknowledged", "resolved"]).optional(),
          limit: z.number().int().min(1).max(500).default(100),
        })
        .optional(),
    )
    .query(async ({ input, ctx }) => {
      const rows = await locatedAlarms()
        .where(and(visibleAlarms(ctx.user), input?.status ? eq(alarms.status, input.status) : undefined))
        .orderBy(desc(alarms.triggeredAt), desc(alarms.id))
        .limit(input?.limit ?? 100);
      return rows.map(({ alarm, timezone: _zone, ...at }) => ({ ...alarm, ...at }));
    }),

  counts: authed.query(async ({ ctx }) => {
    const rows = await getDb()
      .select({ status: alarms.status, n: sql<number>`count(*)` })
      .from(alarms)
      .leftJoin(meters, eq(meters.id, alarms.meterId))
      .leftJoin(gateways, eq(gateways.id, sql`coalesce(${meters.gatewayId}, ${alarms.gatewayId})`))
      .where(visibleAlarms(ctx.user))
      .groupBy(alarms.status);
    const counts = { active: 0, acknowledged: 0, resolved: 0 };
    for (const r of rows) counts[r.status] = Number(r.n);
    return counts;
  }),

  /** "Seen, I am on it": nobody else is called about it. */
  acknowledge: operator.input(id).mutation(async ({ input, ctx }) => {
    const a = await alarmFor(ctx.user, input.id);
    Object.assign(ctx.audit, { note: a.alarm.message, orgId: a.orgId });
    const seen = { status: "acknowledged" as const, acknowledgedAt: new Date(), acknowledgedBy: ctx.user?.id ?? null };
    const done = await getDb().transaction(async (tx) => {
      const [res] = await tx
        .update(alarms)
        .set(seen)
        .where(and(eq(alarms.id, input.id), eq(alarms.status, "active")));
      if (res.affectedRows === 1) await announceAcknowledged(tx, { ...a, alarm: { ...a.alarm, ...seen } });
      return res.affectedRows === 1;
    });
    // Somebody else may have been quicker, which is just as well.
    if (!done && (await locateAlarm(input.id))?.alarm.status !== "acknowledged") throw alreadyOver();
    return { ok: true };
  }),

  /** Closed by a person. It is not raised again before the condition has ended
   *  and come back. */
  resolve: operator.input(id).mutation(async ({ input, ctx }) => {
    const a = await alarmFor(ctx.user, input.id);
    Object.assign(ctx.audit, { note: a.alarm.message, orgId: a.orgId });
    if ((await closeAlarms(eq(alarms.id, input.id), ctx.user?.id ?? null)) === 0) throw alreadyOver();
    return { ok: true };
  }),

  // ─── Rules ─────────────────────────────────────────────────────────────────
  /** Those of the organisation, and those that hold for everybody. */
  listRules: authed.query(async ({ ctx }) => {
    const rows = await getDb()
      .select({ rule: alarmRules, meterName: meters.name, orgName: orgs.name })
      .from(alarmRules)
      .leftJoin(meters, eq(alarmRules.meterId, meters.id))
      .leftJoin(orgs, eq(alarmRules.orgId, orgs.id))
      .where(ownOrShared(ctx.user, alarmRules.orgId))
      .orderBy(desc(alarmRules.createdAt), desc(alarmRules.id));
    return rows.map(({ rule, ...names }) => ({ ...rule, ...names, everybody: rule.orgId === null, mayChange: mayChange(ctx.user, rule) }));
  }),

  createRule: engineer
    .input(
      ruleInput.extend({
        // Any key a profile defines; a device that does not report it is not
        // judged by the rule. (Also not "gatewayOffline": a gateway that stops
        // reporting raises its alarm without a rule.)
        metric: z.string().trim().min(1).max(64),
        /** null = every device of the organisation. */
        meterId: z.number().nullable().optional(),
        /** For a platform administrator: null = for everybody. */
        orgId: z.number().nullable().optional(),
      }),
    )
    .mutation(async ({ input: { meterId = null, orgId, metric, ...input }, ctx }) => {
      if (metric === "gatewayOffline") {
        throw new TRPCError({ code: "BAD_REQUEST", message: "A gateway that stops reporting raises an alarm by itself: no rule is needed" });
      }
      let owner: number | null;
      if (meterId === null) owner = await ownerOrShared(ctx.user, orgId);
      else {
        const ofDevice = await meterOrg(meterId);
        assertOrgWrite(ctx.user, ofDevice, "Device");
        owner = ofDevice!;
      }
      ctx.audit.orgId = owner;
      const [rule] = await getDb()
        .insert(alarmRules)
        .values({ ...checked(input), metric, meterId, orgId: owner })
        .$returningId();
      ruleWatch.forgetRules();
      return { ok: true, id: rule.id };
    }),

  updateRule: engineer.input(ruleInput.extend({ id: z.number() })).mutation(async ({ input: { id: ruleId, ...input }, ctx }) => {
    const before = await ruleFor(ctx.user, ruleId);
    const after = checked(input);
    const limits = (r: typeof after | typeof before) => `${r.operator} ${r.threshold} for ${r.durationSec} s, ${r.severity}`;
    Object.assign(ctx.audit, { note: `${before.name}: ${limits(before)} → ${limits(after)}`, orgId: before.orgId });
    await getDb().update(alarmRules).set(after).where(eq(alarmRules.id, ruleId));
    // Another question altogether: what was found by the old one means nothing.
    if (after.operator !== before.operator) await ruleWatch.forgetRule(ruleId, ctx.user?.id ?? null);
    else ruleWatch.forgetRules();
    return { ok: true };
  }),

  /** Switched off, it closes what it has raised: it would never find that this
   *  is over. */
  toggleRule: engineer.input(z.object({ id: z.number(), enabled: z.boolean() })).mutation(async ({ input, ctx }) => {
    const rule = await ruleFor(ctx.user, input.id);
    Object.assign(ctx.audit, { note: rule.name, orgId: rule.orgId });
    await getDb().update(alarmRules).set({ enabled: input.enabled }).where(eq(alarmRules.id, input.id));
    if (input.enabled) ruleWatch.forgetRules();
    else await ruleWatch.forgetRule(input.id, ctx.user?.id ?? null);
    return { ok: true };
  }),

  deleteRule: engineer.input(id).mutation(async ({ input, ctx }) => {
    const rule = await ruleFor(ctx.user, input.id);
    Object.assign(ctx.audit, { note: rule.name, orgId: rule.orgId });
    const db = getDb();
    await db.delete(alarmRules).where(eq(alarmRules.id, input.id));
    await db.delete(alarmSuppressions).where(and(eq(alarmSuppressions.scope, "rule"), eq(alarmSuppressions.refId, input.id)));
    await ruleWatch.forgetRule(input.id, ctx.user?.id ?? null);
    return { ok: true };
  }),
});
