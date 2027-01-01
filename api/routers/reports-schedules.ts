// Reports by schedule. An engineer sets them up, an operator may send one now.
import { z } from "zod";
import { eq } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import { authed, createRouter, engineer, operator } from "../middleware";
import { getDb } from "../queries/connection";
import { reportSchedules, type ReportSchedule } from "@db/schema";
import { LANGUAGES } from "@contracts/server-texts";
import { isTimeZone, localDate } from "@contracts/tz";
import { MailFailedError, MailNotConfiguredError } from "../lib/mailer";
import { REPORT_FORMATS } from "../reports/files";
import { nothingBefore, periodOf, reasonOf, sendReport, zoneOf } from "../reports/scheduler";
import { assertOrgWrite, assertSiteOf, orgForNew, orgWhere, type Caller } from "../lib/org-scope";

async function mine(user: Caller | null, id: number): Promise<ReportSchedule> {
  const [row] = await getDb().select().from(reportSchedules).where(eq(reportSchedules.id, id)).limit(1);
  assertOrgWrite(user, row?.orgId, "Schedule");
  return row;
}

const fields = z.object({
  /** Null: all sites. */
  siteId: z.number().nullable(),
  name: z.string().trim().min(1).max(255),
  frequency: z.enum(["daily", "weekly", "monthly"]),
  format: z.enum(REPORT_FORMATS),
  recipients: z.array(z.string().trim().email().max(255)).min(1).max(20),
  hourLocal: z.number().int().min(0).max(23),
  /** Of whoever sets it up: for all sites. */
  timezone: z.string().max(64).refine(isTimeZone, "Unknown time zone"),
  language: z.enum(LANGUAGES),
  enabled: z.boolean(),
});
// Only here: in an update, what is not said stays as it is.
const newSchedule = fields.extend({
  siteId: fields.shape.siteId.default(null),
  timezone: fields.shape.timezone.default("UTC"),
  language: fields.shape.language.default("en"),
  enabled: fields.shape.enabled.default(true),
});

export const reportSchedulesRouter = createRouter({
  list: authed.query(({ ctx }) =>
    getDb().select().from(reportSchedules).where(orgWhere(ctx.user, reportSchedules.orgId)).orderBy(reportSchedules.name, reportSchedules.id),
  ),

  create: engineer.input(newSchedule).mutation(async ({ input, ctx }) => {
    const orgId = await orgForNew(ctx.user, { siteId: input.siteId, shared: true });
    const [{ id }] = await getDb()
      .insert(reportSchedules)
      .values({ ...input, reportedUntil: nothingBefore(input, await zoneOf(input)), createdBy: ctx.user?.id ?? null, orgId })
      .$returningId();
    return { id };
  }),

  update: engineer
    .input(z.object({ id: z.number(), patch: fields.partial() }))
    .mutation(async ({ input: { id, patch }, ctx }) => {
      const before = await mine(ctx.user, id);
      await assertSiteOf(ctx.user, patch.siteId, before.orgId);
      const after = { ...before, ...patch };
      // It goes on from now with its next period, and what is reported stays so.
      const began = after.enabled && (!before.enabled || after.frequency !== before.frequency || after.hourLocal !== before.hourLocal || after.siteId !== before.siteId || after.timezone !== before.timezone);
      const from = began ? nothingBefore(after, await zoneOf(after)) : null;
      await getDb()
        .update(reportSchedules)
        .set({ ...patch, ...(from !== null && from > (before.reportedUntil ?? "") ? { reportedUntil: from, lastError: null } : {}) })
        .where(eq(reportSchedules.id, id));
      return { ok: true };
    }),

  remove: engineer.input(z.object({ id: z.number() })).mutation(async ({ input, ctx }) => {
    ctx.audit.note = (await mine(ctx.user, input.id)).name;
    await getDb().delete(reportSchedules).where(eq(reportSchedules.id, input.id));
    return { ok: true };
  }),

  /** The report of the day, week or month that is not over yet, to see that it
   *  arrives. The schedule itself goes on as if nothing had been sent. */
  runNow: operator.input(z.object({ id: z.number() })).mutation(async ({ input, ctx }) => {
    const schedule = await mine(ctx.user, input.id);
    const timezone = await zoneOf(schedule);
    try {
      return await sendReport(schedule, periodOf(schedule.frequency, localDate(timezone, Date.now())), timezone);
    } catch (err) {
      if (!(err instanceof MailFailedError || err instanceof MailNotConfiguredError)) throw err;
      throw new TRPCError({ code: "UNPROCESSABLE_CONTENT", message: `The report was made, but not sent: ${reasonOf(err)}`, cause: err });
    }
  }),
});
