// Reports that come by themselves, by mail: every day, week or month.
//
// A period is reported on once, at the chosen hour after it has ended, by the
// clocks of the site. When the platform was not running at that hour, or the
// mail server did not take the report, it comes as soon as it can, until the
// next period is over and its report is due instead.
import { TRPCError } from "@trpc/server";
import { eq } from "drizzle-orm";
import { getDb } from "../queries/connection";
import { reportSchedules, sites, type ReportSchedule } from "@db/schema";
import { cellText, keyFigures, markOf, UNIT, type EnergyReport } from "@contracts/energy-report";
import { reportText } from "@contracts/report-texts";
import type { Language } from "@contracts/server-texts";
import { addDays, localClock, localDate } from "@contracts/tz";
import { energyReport } from "./energy";
import { aboutText, periodText, reportFile } from "./files";
import { captureError, guarded } from "../lib/error-reporting";
import { withLease } from "../lib/leader";
import { MailFailedError, MailNotConfiguredError, sendMail, type MailResult } from "../lib/mailer";

const TICK_MIN = Number(process.env.REPORT_TICK_MIN || 5);
const TRY_AGAIN_MS = 30 * 60_000;

let timer: NodeJS.Timeout | null = null;

export function startReportLoop(): void {
  if (timer) return;
  if (!(TICK_MIN > 0)) {
    console.log("[reports] no reports are sent by schedule: REPORT_TICK_MIN is 0");
    return;
  }
  const tick = guarded("report-scheduler", () => withLease("report-scheduler", () => reportTick(), { holdForMs: 30 * 60_000 }));
  timer = setInterval(() => void tick(), TICK_MIN * 60_000);
  timer.unref();
  void tick();
}

// ─── Which period ────────────────────────────────────────────────────────────

type Frequency = ReportSchedule["frequency"];

export interface Period {
  from: string;
  to: string;
  /** The first day after it. */
  next: string;
}

/** The day, the week from Monday to Sunday, or the month that a date is in. */
export function periodOf(frequency: Frequency, date: string): Period {
  if (frequency === "daily") return { from: date, to: date, next: addDays(date, 1) };
  if (frequency === "weekly") {
    const monday = addDays(date, -((new Date(`${date}T00:00:00Z`).getUTCDay() + 6) % 7));
    return { from: monday, to: addDays(monday, 6), next: addDays(monday, 7) };
  }
  const from = `${date.slice(0, 7)}-01`;
  const next = `${addDays(from, 31).slice(0, 7)}-01`;
  return { from, to: addDays(next, -1), next };
}

/** The last period whose report should be out by now. */
export function duePeriod({ frequency, hourLocal }: Pick<ReportSchedule, "frequency" | "hourLocal">, timezone: string, now = Date.now()): Period {
  const today = localDate(timezone, now);
  const day = localClock(timezone, new Date(now)).min >= hourLocal * 60 ? today : addDays(today, -1);
  return periodOf(frequency, addDays(periodOf(frequency, day).from, -1));
}

/** A schedule that begins now, or begins anew, does not catch up on the past. */
export const nothingBefore = (s: Pick<ReportSchedule, "frequency" | "hourLocal">, timezone: string): string => duePeriod(s, timezone).next;

/** Where its days begin and end: at its site, or where it says itself. */
export async function zoneOf(s: Pick<ReportSchedule, "siteId" | "timezone">): Promise<string> {
  if (s.siteId === null) return s.timezone ?? "UTC";
  const [site] = await getDb().select({ timezone: sites.timezone }).from(sites).where(eq(sites.id, s.siteId)).limit(1);
  return site?.timezone ?? s.timezone ?? "UTC";
}

/** The period that this schedule still has to report on, if there is one. */
function owed(s: ReportSchedule, timezone: string, now: number): Period | null {
  // Schedules from before this was kept have only the time of their last run.
  const until = s.reportedUntil ?? localDate(timezone, (s.lastRunAt ?? s.createdAt).getTime());
  const due = duePeriod(s, timezone, now);
  return due.next > until ? due : null;
}

// ─── Sending ─────────────────────────────────────────────────────────────────

/** The mail itself says the most important, the file everything. */
function mailText(report: EnergyReport, name: string, lang: Language): string {
  const figures = keyFigures(report).map(
    ({ column: { name: what, kind }, cell }) => `${reportText(what, lang)}: ${markOf(cell)}${cellText(cell, kind, lang)}${UNIT[kind] ? ` ${UNIT[kind]}` : ""}`,
  );
  return [name, `${aboutText(report, lang)}, ${periodText(report, lang)}`, "", ...figures, "", reportText("The details are in the attached file.", lang)].join("\n");
}

export interface SentReport {
  file: string;
  from: string;
  to: string;
  recipients: number;
  /** "log": this installation only writes its mails to the log. */
  transport: MailResult["transport"];
}

/** Make the report about these days and mail it to whom the schedule names. */
export async function sendReport(s: ReportSchedule, { from, to }: Pick<Period, "from" | "to">, timezone: string): Promise<SentReport> {
  const report = await energyReport({
    about: s.siteId === null ? "all" : { siteId: s.siteId },
    from,
    to,
    by: "day",
    timezone,
    // "All sites" are those of its organisation; a schedule of the platform
    // itself, which has none, reports on every one.
    orgId: s.orgId ?? undefined,
  });
  const file = await reportFile(report, s.format, { lang: s.language, timezone, title: s.name });
  const recipients = (s.recipients as unknown[]).filter((r): r is string => typeof r === "string");
  const { transport } = await sendMail({
    to: recipients,
    subject: `${s.name} – ${periodText(report, s.language)}`,
    text: mailText(report, s.name, s.language),
    attachments: [{ filename: file.name, content: file.content }],
  });
  return { file: file.name, from: report.from, to: report.to, recipients: recipients.length, transport };
}

/** What went wrong, for whoever has the schedule. */
export const reasonOf = (e: unknown): string =>
  e instanceof MailNotConfiguredError
    ? "email is not set up on this server"
    : e instanceof MailFailedError
      ? `the mail server did not take it: ${e.message}`
      : e instanceof TRPCError
        ? e.message
        : "the report could not be made";

export async function reportTick(now = Date.now()): Promise<void> {
  const db = getDb();
  for (const s of await db.select().from(reportSchedules).where(eq(reportSchedules.enabled, true)).orderBy(reportSchedules.id)) {
    if (s.lastError !== null && s.lastRunAt && now - s.lastRunAt.getTime() < TRY_AGAIN_MS) continue;
    const done = (set: Partial<ReportSchedule>) => db.update(reportSchedules).set({ lastRunAt: new Date(now), ...set }).where(eq(reportSchedules.id, s.id));
    // What goes wrong with one is no reason not to send the others.
    try {
      const timezone = await zoneOf(s);
      const due = owed(s, timezone, now);
      if (!due) continue;
      const sent = await sendReport(s, due, timezone);
      await done({ reportedUntil: due.next, lastError: null });
      console.log(`[reports] schedule ${s.id}: ${sent.from} to ${sent.to} sent to ${sent.recipients} (${sent.transport})`);
    } catch (err) {
      await done({ lastError: reasonOf(err) });
      captureError(err, { task: "report-schedule", scheduleId: s.id });
    }
  }
}
