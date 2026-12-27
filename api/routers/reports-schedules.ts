// v8/D3: scheduled reports. An engineer sets them up, an operator may run one.
// Wired as reports.schedules.
import { z } from "zod";
import { eq } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import { authed, createRouter, engineer, operator } from "../middleware";
import { getDb } from "../queries/connection";
import { reportSchedules, type ReportSchedule } from "@db/schema";
import { MailFailedError } from "../lib/mailer";
import { runSchedule } from "../reports/scheduler";
import { assertOrgWrite, assertSiteOf, orgForNew, orgWhere, type Caller } from "../lib/org-scope";

async function mine(user: Caller | null, id: number): Promise<ReportSchedule> {
  const [row] = await getDb().select().from(reportSchedules).where(eq(reportSchedules.id, id)).limit(1);
  assertOrgWrite(user, row?.orgId, "Schedule");
  return row;
}

const scheduleInput = z.object({
  siteId: z.number().nullable().optional(), // null = all sites (fleet report)
  name: z.string().min(1).max(255),
  frequency: z.enum(["daily", "weekly", "monthly"]),
  format: z.enum(["xlsx", "pdf"]),
  recipients: z.array(z.string().email().max(255)).min(1).max(20),
  hourLocal: z.number().int().min(0).max(23),
  enabled: z.boolean().optional(),
});

export const reportSchedulesRouter = createRouter({
  list: authed.query(async ({ ctx }) => {
    const db = getDb();
    return db.select().from(reportSchedules).where(orgWhere(ctx.user, reportSchedules.orgId)).orderBy(reportSchedules.id);
  }),

  create: engineer.input(scheduleInput).mutation(async ({ input, ctx }) => {
    const orgId = await orgForNew(ctx.user, { siteId: input.siteId, shared: true });
    const res = await getDb()
      .insert(reportSchedules)
      .values({ ...input, siteId: input.siteId ?? null, createdBy: ctx.user?.id ?? null, orgId })
      .$returningId();
    return { id: res[0].id };
  }),

  update: engineer
    .input(z.object({ id: z.number(), patch: scheduleInput.partial() }))
    .mutation(async ({ input, ctx }) => {
      const schedule = await mine(ctx.user, input.id);
      await assertSiteOf(ctx.user, input.patch.siteId, schedule.orgId);
      await getDb().update(reportSchedules).set(input.patch).where(eq(reportSchedules.id, input.id));
      return { ok: true };
    }),

  remove: engineer.input(z.object({ id: z.number() })).mutation(async ({ input, ctx }) => {
    ctx.audit.note = (await mine(ctx.user, input.id)).name;
    await getDb().delete(reportSchedules).where(eq(reportSchedules.id, input.id));
    return { ok: true };
  }),

  // Immediate generate + send over the CURRENT period to date (testing path).
  runNow: operator.input(z.object({ id: z.number() })).mutation(async ({ input, ctx }) => {
    const schedule = await mine(ctx.user, input.id);
    try {
      return await runSchedule(schedule, { current: true });
    } catch (err) {
      if (!(err instanceof MailFailedError)) throw err;
      throw new TRPCError({ code: "UNPROCESSABLE_CONTENT", message: `The report was made, but the mail server did not take it: ${err.message}`, cause: err });
    }
  }),
});
