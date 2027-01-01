import { z } from "zod";
import { createRouter, authed } from "../middleware";
import { LANGUAGES } from "@contracts/server-texts";
import { isDate, isTimeZone } from "@contracts/tz";
import { energyReport, type ReportAsked } from "../reports/energy";
import { REPORT_FORMATS, reportFile } from "../reports/files";
import { reportSchedulesRouter } from "./reports-schedules";
import { assertOrgRead, isSuper, meterOrg, siteOrg, type Caller } from "../lib/org-scope";

const DATE = z.string().refine(isDate, "A date is written like 2026-12-27");

const asked = z
  .object({
    /** One of them, or neither: all sites. */
    meterId: z.number().optional(),
    siteId: z.number().optional(),
    from: DATE,
    to: DATE,
    by: z.enum(["day", "month"]).default("day"),
    /** Of whoever asks: for devices that are at no site. */
    timezone: z.string().max(64).refine(isTimeZone, "Unknown time zone").default("UTC"),
  })
  .refine((v) => v.from <= v.to, "The end must be after the beginning");

async function reportFor(user: Caller | null, { meterId, siteId, ...time }: z.infer<typeof asked>) {
  const about: ReportAsked["about"] = meterId !== undefined ? { meterId } : siteId !== undefined ? { siteId } : "all";
  if (about !== "all") assertOrgRead(user, "meterId" in about ? await meterOrg(about.meterId) : await siteOrg(about.siteId), "meterId" in about ? "Device" : "Site");
  return energyReport({ about, ...time, orgId: isSuper(user) ? undefined : (user?.orgId ?? -1) });
}

export const reportsRouter = createRouter({
  energy: authed.input(asked).query(({ input, ctx }) => reportFor(ctx.user, input)),

  /** The same as a file. */
  file: authed.input(z.object({ report: asked, format: z.enum(REPORT_FORMATS), language: z.enum(LANGUAGES) })).query(async ({ input, ctx }) => {
    const { name, content } = await reportFile(await reportFor(ctx.user, input.report), input.format, { lang: input.language, timezone: input.report.timezone });
    return { name, base64: content.toString("base64") };
  }),

  schedules: reportSchedulesRouter,
});
