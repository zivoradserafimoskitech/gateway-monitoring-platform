// Who is told about alarms, where, and when they are not.
//
// Everything here belongs to an organisation: that of the site, the device or
// the channel it is about. What belongs to none is the platform's and holds for
// everybody. All see it, and only a platform administrator changes it.
import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { and, desc, eq, inArray, isNotNull, max, or, sql } from "drizzle-orm";
import { LANGUAGES, sentence, type Language } from "@contracts/server-texts";
import { isTimeZone } from "@contracts/tz";
import {
  alarmNotifications,
  alarmRules,
  alarmSuppressions,
  alarms,
  maintenanceWindows,
  meters,
  notificationChannels,
  onCallShifts,
  orgs,
  sites,
  users,
} from "@db/schema";
import type { NotificationChannel } from "@db/schema";
import { send, shownTarget, wrongTarget, type ChannelType } from "../alarms/channels";
import { forgetMaintenance } from "../alarms/quiet";
import { escalateAfterMs } from "../alarms/sweep";
import {
  assertMayChange,
  assertOrgWrite,
  isSuper,
  mayChange,
  meterOrg,
  orgWhere,
  ownerOrShared,
  ownOrShared,
  siteOrg,
  stampOrg,
  type Caller,
} from "../lib/org-scope";
import { authed, createRouter, engineer, operator } from "../middleware";
import { getDb } from "../queries/connection";
import { thisSecond } from "../queries/time";

const id = z.object({ id: z.number() });

function assertTarget(type: ChannelType, target: string): void {
  const wrong = wrongTarget(type, target);
  if (wrong) throw new TRPCError({ code: "BAD_REQUEST", message: wrong });
}

async function channelToChange(user: Caller | null, channelId: number): Promise<NotificationChannel> {
  const [channel] = await getDb().select().from(notificationChannels).where(eq(notificationChannels.id, channelId)).limit(1);
  assertMayChange(user, channel, "Channel");
  return channel;
}

/** A silence is over from now on. One that has begun stays on record: it says
 *  why nobody was called. */
async function endSilence(table: typeof maintenanceWindows | typeof alarmSuppressions, row: { id: number; startsAt: Date; endsAt: Date }): Promise<void> {
  const now = thisSecond();
  if (row.endsAt <= now) throw new TRPCError({ code: "CONFLICT", message: "This is over already" });
  if (row.startsAt > now) await getDb().delete(table).where(eq(table.id, row.id));
  else await getDb().update(table).set({ endsAt: now }).where(eq(table.id, row.id));
}

const period = { startsAt: z.date(), endsAt: z.date() };
function assertPeriod(p: { startsAt: Date; endsAt: Date }): void {
  if (p.endsAt <= p.startsAt) throw new TRPCError({ code: "BAD_REQUEST", message: "The end must be after the beginning" });
  if (p.endsAt <= new Date()) throw new TRPCError({ code: "BAD_REQUEST", message: "The end must be in the future" });
}

const language = z.enum(LANGUAGES);

/** When a channel was last tried by hand: a test is a message to somebody, and
 *  not for sending them one after the other. */
const testedAt = new Map<number, number>();
const TEST_EVERY_MS = 30_000;

const testMessage = (name: string, lang: Language) => {
  const text = sentence('This is a test of the channel "{}". Alarms will arrive here.', [name], lang);
  return { subject: sentence("Test message", [], lang), text, json: { kind: "test", text, at: new Date().toISOString() } };
};

export const notificationsRouter = createRouter({
  /** What was set where the server is installed. */
  settings: authed.query(() => ({ escalateAfterMin: escalateAfterMs() / 60_000 })),

  // ─── Channels ──────────────────────────────────────────────────────────────
  channels: authed.query(async ({ ctx }) => {
    const db = getDb();
    const rows = await db
      .select({ channel: notificationChannels, orgName: orgs.name })
      .from(notificationChannels)
      .leftJoin(orgs, eq(orgs.id, notificationChannels.orgId))
      .where(ownOrShared(ctx.user, notificationChannels.orgId))
      .orderBy(desc(notificationChannels.createdAt), desc(notificationChannels.id));
    // How the last message went: whether a channel works should be seen here
    // and not when somebody has not been told.
    const tried = or(inArray(alarmNotifications.status, ["sent", "failed"]), and(eq(alarmNotifications.status, "pending"), isNotNull(alarmNotifications.error)));
    const newest = db.select({ id: max(alarmNotifications.id) }).from(alarmNotifications).where(tried).groupBy(alarmNotifications.channelId);
    const last = new Map(
      (
        await db
          .select({
            channelId: alarmNotifications.channelId,
            status: alarmNotifications.status,
            error: alarmNotifications.error,
            at: sql<Date>`coalesce(${alarmNotifications.sentAt}, ${alarmNotifications.createdAt})`.mapWith(alarmNotifications.createdAt),
          })
          .from(alarmNotifications)
          .where(inArray(alarmNotifications.id, newest))
      ).map((l) => [l.channelId, l]),
    );
    return rows.map(({ channel: { target, enabled, escalation, ...c }, orgName }) => {
      const change = mayChange(ctx.user, c);
      const l = last.get(c.id);
      return {
        ...c,
        enabled: enabled === 1,
        escalation: escalation === 1,
        orgName,
        everybody: c.orgId === null,
        mayChange: change,
        // Of the platform's channels others see that they are there.
        target: change ? shownTarget(c.type, target) : null,
        last: l ? { at: l.at, status: l.status, error: change ? l.error : null } : null,
      };
    });
  }),

  createChannel: engineer
    .input(
      z.object({
        name: z.string().trim().min(1).max(255),
        type: z.enum(["webhook", "telegram", "email"]),
        target: z.string().trim().min(1).max(1000),
        /** Told when nobody has reacted to an alarm, instead of at once. */
        escalation: z.boolean().default(false),
        language: language.default("en"),
        /** For a platform administrator: null = told about everybody's alarms. */
        orgId: z.number().nullable().optional(),
      }),
    )
    .mutation(async ({ ctx, input: { orgId, escalation, ...input } }) => {
      assertTarget(input.type, input.target);
      const owner = await ownerOrShared(ctx.user, orgId);
      ctx.audit.orgId = owner;
      const [channel] = await getDb()
        .insert(notificationChannels)
        .values({ ...input, escalation: escalation ? 1 : 0, orgId: owner })
        .$returningId();
      return { id: channel.id };
    }),

  updateChannel: engineer
    .input(
      z.object({
        id: z.number(),
        name: z.string().trim().min(1).max(255).optional(),
        /** Only when it changes: it is shown in part, and never given out. */
        target: z.string().trim().min(1).max(1000).optional(),
        escalation: z.boolean().optional(),
        language: language.optional(),
        enabled: z.boolean().optional(),
      }),
    )
    .mutation(async ({ ctx, input: { id: channelId, escalation, enabled, ...input } }) => {
      const channel = await channelToChange(ctx.user, channelId);
      ctx.audit.note = channel.name;
      ctx.audit.orgId = channel.orgId;
      if (input.target !== undefined) assertTarget(channel.type, input.target);
      const set = {
        ...input,
        ...(escalation !== undefined ? { escalation: escalation ? 1 : 0 } : {}),
        ...(enabled !== undefined ? { enabled: enabled ? 1 : 0 } : {}),
      };
      if (Object.values(set).some((v) => v !== undefined)) {
        await getDb().update(notificationChannels).set(set).where(eq(notificationChannels.id, channelId));
      }
      return { ok: true };
    }),

  /** Send something now, and say how it went. */
  testChannel: engineer.input(id).mutation(async ({ ctx, input }) => {
    const channel = await channelToChange(ctx.user, input.id);
    ctx.audit.note = channel.name;
    ctx.audit.orgId = channel.orgId;
    const now = Date.now();
    if (now - (testedAt.get(channel.id) ?? 0) < TEST_EVERY_MS) {
      throw new TRPCError({ code: "TOO_MANY_REQUESTS", message: "A test has just been sent: wait half a minute" });
    }
    testedAt.set(channel.id, now);
    const outcome = await send(channel, testMessage(channel.name, channel.language));
    return outcome.sent ? { sent: true as const, error: null } : { sent: false as const, error: outcome.error };
  }),

  removeChannel: engineer.input(id).mutation(async ({ ctx, input }) => {
    const channel = await channelToChange(ctx.user, input.id);
    ctx.audit.note = channel.name;
    ctx.audit.orgId = channel.orgId;
    await getDb().transaction(async (tx) => {
      await tx.delete(notificationChannels).where(eq(notificationChannels.id, channel.id));
      await tx.delete(alarmNotifications).where(eq(alarmNotifications.channelId, channel.id));
      await tx.delete(onCallShifts).where(eq(onCallShifts.channelId, channel.id));
    });
    return { ok: true };
  }),

  /** Whether each message arrived, and why not. */
  deliveries: authed.input(z.object({ limit: z.number().int().min(1).max(200).default(50) })).query(async ({ ctx, input }) => {
    const rows = await getDb()
      .select({
        message: alarmNotifications,
        alarm: alarms.message,
        severity: alarms.severity,
        channelName: notificationChannels.name,
        channelType: notificationChannels.type,
        channelOrg: notificationChannels.orgId,
      })
      .from(alarmNotifications)
      .leftJoin(alarms, eq(alarms.id, alarmNotifications.alarmId))
      .leftJoin(notificationChannels, eq(notificationChannels.id, alarmNotifications.channelId))
      .where(orgWhere(ctx.user, alarmNotifications.orgId))
      .orderBy(desc(alarmNotifications.createdAt), desc(alarmNotifications.id))
      .limit(input.limit);
    return rows.map(({ message: { orgId: _org, ...m }, channelOrg, ...r }) => ({
      ...m,
      ...r,
      // What a channel of the platform answers is not for everybody.
      error: m.status === "skipped" || mayChange(ctx.user, { orgId: channelOrg }) ? m.error : null,
    }));
  }),

  // ─── Planned work ──────────────────────────────────────────────────────────
  maintenance: authed.query(async ({ ctx }) => {
    const rows = await getDb()
      .select({ window: maintenanceWindows, siteName: sites.name, orgName: orgs.name })
      .from(maintenanceWindows)
      .leftJoin(sites, eq(maintenanceWindows.siteId, sites.id))
      .leftJoin(orgs, eq(maintenanceWindows.orgId, orgs.id))
      .where(ownOrShared(ctx.user, maintenanceWindows.orgId))
      .orderBy(desc(maintenanceWindows.startsAt), desc(maintenanceWindows.id))
      .limit(200);
    return rows.map(({ window, ...names }) => ({ ...window, ...names, everybody: window.orgId === null, mayChange: mayChange(ctx.user, window) }));
  }),

  createMaintenance: operator
    .input(
      z.object({
        /** null = every site of the organisation. */
        siteId: z.number().nullable().optional(),
        orgId: z.number().nullable().optional(),
        ...period,
        note: z.string().trim().max(500).optional(),
      }),
    )
    .mutation(async ({ ctx, input: { siteId = null, orgId, ...input } }) => {
      assertPeriod(input);
      let owner: number | null;
      if (siteId === null) owner = await ownerOrShared(ctx.user, orgId);
      else {
        const ofSite = await siteOrg(siteId);
        assertOrgWrite(ctx.user, ofSite, "Site");
        owner = ofSite!;
      }
      ctx.audit.orgId = owner;
      const [window] = await getDb()
        .insert(maintenanceWindows)
        .values({ siteId, startsAt: input.startsAt, endsAt: input.endsAt, note: input.note || null, orgId: owner })
        .$returningId();
      forgetMaintenance();
      return { id: window.id };
    }),

  /** Ends one that is going on; takes back one that has not begun. */
  endMaintenance: operator.input(id).mutation(async ({ ctx, input }) => {
    const [window] = await getDb().select().from(maintenanceWindows).where(eq(maintenanceWindows.id, input.id)).limit(1);
    assertMayChange(ctx.user, window, "Maintenance window");
    ctx.audit.orgId = window.orgId;
    await endSilence(maintenanceWindows, window);
    forgetMaintenance();
    return { ok: true };
  }),

  // ─── Silenced with a reason ────────────────────────────────────────────────
  // Narrower than planned work, and different in kind: the alarm is raised and
  // stays on record with the reason. Only nobody is called about it.
  suppressions: authed.query(async ({ ctx }) => {
    const rows = await getDb()
      .select({
        row: alarmSuppressions,
        ruleName: alarmRules.name,
        meterName: meters.name,
        siteName: sites.name,
        by: users.name,
        orgName: orgs.name,
      })
      .from(alarmSuppressions)
      .leftJoin(alarmRules, and(eq(alarmSuppressions.scope, "rule"), eq(alarmRules.id, alarmSuppressions.refId)))
      .leftJoin(meters, and(eq(alarmSuppressions.scope, "meter"), eq(meters.id, alarmSuppressions.refId)))
      .leftJoin(sites, and(eq(alarmSuppressions.scope, "site"), eq(sites.id, alarmSuppressions.refId)))
      .leftJoin(users, eq(users.id, alarmSuppressions.createdBy))
      .leftJoin(orgs, eq(orgs.id, alarmSuppressions.orgId))
      .where(ownOrShared(ctx.user, alarmSuppressions.orgId))
      .orderBy(desc(alarmSuppressions.startsAt), desc(alarmSuppressions.id))
      .limit(200);
    return rows.map(({ row, ruleName, meterName, siteName, ...names }) => ({
      ...row,
      ...names,
      about: ruleName ?? meterName ?? siteName,
      everybody: row.orgId === null,
      mayChange: mayChange(ctx.user, row),
    }));
  }),

  createSuppression: operator
    .input(
      z.object({
        scope: z.enum(["rule", "meter", "site"]),
        refId: z.number().int().positive(),
        ...period,
        // Without a reason an installation ends up quiet for good, and nobody
        // remembers why.
        reason: z.string().trim().min(1).max(255),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      assertPeriod(input);
      let owner: number | null;
      if (input.scope === "rule") {
        const [rule] = await getDb().select({ orgId: alarmRules.orgId }).from(alarmRules).where(eq(alarmRules.id, input.refId)).limit(1);
        // A rule that holds for everybody can be silenced by each for itself.
        if (rule?.orgId !== null) assertOrgWrite(ctx.user, rule?.orgId, "Alarm rule");
        owner = rule!.orgId ?? (isSuper(ctx.user) ? null : stampOrg(ctx.user));
      } else {
        const [of, what] = input.scope === "meter" ? [await meterOrg(input.refId), "Device"] : [await siteOrg(input.refId), "Site"];
        assertOrgWrite(ctx.user, of, what);
        owner = of!;
      }
      ctx.audit.orgId = owner;
      const [row] = await getDb()
        .insert(alarmSuppressions)
        .values({ ...input, createdBy: ctx.user?.id ?? null, orgId: owner })
        .$returningId();
      return { id: row.id };
    }),

  endSuppression: operator.input(id).mutation(async ({ ctx, input }) => {
    const [row] = await getDb().select().from(alarmSuppressions).where(eq(alarmSuppressions.id, input.id)).limit(1);
    assertMayChange(ctx.user, row, "Suppression");
    ctx.audit.note = row.reason;
    ctx.audit.orgId = row.orgId;
    await endSilence(alarmSuppressions, row);
    return { ok: true };
  }),

  // ─── On duty ───────────────────────────────────────────────────────────────
  // Without shifts every channel is told at any hour. In an hour that no shift
  // covers all of them are told as well: once too often can be put right.
  onCall: authed.query(async ({ ctx }) => {
    const rows = await getDb()
      .select({ shift: onCallShifts, channelName: notificationChannels.name, orgName: orgs.name })
      .from(onCallShifts)
      .leftJoin(notificationChannels, eq(onCallShifts.channelId, notificationChannels.id))
      .leftJoin(orgs, eq(onCallShifts.orgId, orgs.id))
      .where(ownOrShared(ctx.user, onCallShifts.orgId))
      .orderBy(desc(onCallShifts.createdAt), desc(onCallShifts.id));
    return rows.map(({ shift, ...names }) => ({ ...shift, ...names, everybody: shift.orgId === null, mayChange: mayChange(ctx.user, shift) }));
  }),

  createShift: engineer
    .input(
      z.object({
        channelId: z.number().int().positive(),
        // Bit 0 = Sunday, same shape as ems_schedules. 127 = every day.
        dayOfWeekMask: z.number().int().min(0).max(127).default(127),
        startMin: z.number().int().min(0).max(1439).default(0),
        // Equal start and end means all day; end < start wraps past midnight.
        endMin: z.number().int().min(0).max(1439).default(0),
        timezone: z.string().max(64).refine(isTimeZone, "Unknown time zone").default("UTC"),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      if (input.dayOfWeekMask === 0) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "A shift on no day of the week would never be on duty" });
      }
      const channel = await channelToChange(ctx.user, input.channelId);
      ctx.audit.orgId = channel.orgId;
      const [shift] = await getDb()
        .insert(onCallShifts)
        .values({ ...input, orgId: channel.orgId })
        .$returningId();
      return { id: shift.id };
    }),

  toggleShift: engineer.input(z.object({ id: z.number(), enabled: z.boolean() })).mutation(async ({ ctx, input }) => {
    const [shift] = await getDb().select().from(onCallShifts).where(eq(onCallShifts.id, input.id)).limit(1);
    assertMayChange(ctx.user, shift, "Shift");
    ctx.audit.orgId = shift.orgId;
    await getDb().update(onCallShifts).set({ enabled: input.enabled }).where(eq(onCallShifts.id, input.id));
    return { ok: true };
  }),

  removeShift: engineer.input(id).mutation(async ({ ctx, input }) => {
    const [shift] = await getDb().select().from(onCallShifts).where(eq(onCallShifts.id, input.id)).limit(1);
    assertMayChange(ctx.user, shift, "Shift");
    ctx.audit.orgId = shift.orgId;
    await getDb().delete(onCallShifts).where(eq(onCallShifts.id, input.id));
    return { ok: true };
  }),
});
