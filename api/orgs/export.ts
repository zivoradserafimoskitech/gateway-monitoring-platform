// §9.14: per-org data export.
//
// A tenant's data has to be able to leave. Before this the only ways out were
// a scheduled energy report (one metric, emailed) and direct database access
// (everybody's data at once). Neither answers "give us our data", which
// arrives as a contract clause, as a regulator's question, or on the day a
// customer moves to another supplier and is entitled to take their history.
//
// Asynchronous because it is not a request-sized job: a year of interval data
// for one site is tens of millions of rows, and a tRPC call trying to return
// it would time out long before it finished.
//
// NDJSON rather than one JSON document: the reader can stream it, and a
// truncated file is detectably truncated instead of being an unparseable blob.
import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { pipeline } from "node:stream/promises";
import { and, asc, eq, getTableColumns, gt, gte, inArray, lte, or, type SQL } from "drizzle-orm";
import type { MySqlColumn, MySqlTable } from "drizzle-orm/mysql-core";
import { getDb } from "../queries/connection";
import {
  alarmNotifications,
  alarmRules,
  alarmSuppressions,
  alarms,
  apiKeys,
  auditLog,
  batteryCapacityEstimates,
  batteryEconomics,
  batteryHealth,
  commands,
  commissioningSignoffs,
  curtailmentAssets,
  dataExports,
  deviceProfiles,
  deviceRegistrations,
  emsDeviceState,
  emsPeakShaving,
  emsPlans,
  emsSchedules,
  gateways,
  gridLimits,
  maintenanceWindows,
  meters,
  notificationChannels,
  onCallShifts,
  orgMemberships,
  orgs,
  reportSchedules,
  sites,
  stateChanges,
  tariffPeriods,
  tariffPrices,
  tariffs,
  users,
  webhookSubscriptions,
} from "@db/schema";
import type { DataExport } from "@db/schema";
import { withLease } from "../lib/leader";
import { getTelemetryStore } from "../telemetry";

const SWEEP_MS = 15_000;
/** Rows per query while streaming a table out. Bounded so one export cannot
 *  pull an arbitrary number of rows into memory at once. */
const PAGE = 5_000;
/** How long a finished archive stays on disk. */
export const EXPORT_TTL_HOURS = parseInt(process.env.EXPORT_TTL_HOURS || "72", 10);
/**
 * How long a download link stays valid.
 *
 * Short on purpose: the token travels in a URL, and URLs end up in proxy logs,
 * browser history and chat messages. Fifteen minutes is enough to start a
 * download and short enough that a leaked link is usually already dead — and
 * the link is re-issuable by anyone who could have asked for the export in the
 * first place, so a expired one costs a click rather than a new export.
 */
export const DOWNLOAD_TTL_MIN = parseInt(process.env.EXPORT_DOWNLOAD_TTL_MIN || "15", 10);

export function exportOutDir(): string {
  const dir = process.env.EXPORT_OUT_DIR || path.join(process.cwd(), "data", "exports");
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function newDownloadToken(): string {
  return randomBytes(32).toString("hex");
}

type Row = Record<string, unknown>;

interface Section {
  name: string;
  rows: AsyncIterable<Row[]>;
}

/** The rows of a table, read a page at a time by its id. */
async function* pages(table: MySqlTable, where: SQL | undefined, only?: string[]): AsyncGenerator<Row[]> {
  const all = getTableColumns(table);
  const columns = only ? Object.fromEntries(only.map((name) => [name, all[name]])) : all;
  const id = all.id;
  if (!id) return void (yield await getDb().select(columns).from(table).where(where));
  for (let after = 0; ; ) {
    const rows: Row[] = await getDb()
      .select(columns)
      .from(table)
      .where(and(where, gt(id, after)))
      .orderBy(asc(id))
      .limit(PAGE);
    if (rows.length > 0) yield rows;
    if (rows.length < PAGE) return;
    after = Number(rows.at(-1)!.id);
  }
}

/**
 * Everything the organisation owns. Without what protects its accounts and
 * integrations: this is a file somebody will send by email.
 */
async function sectionsOf(job: DataExport): Promise<Section[]> {
  const db = getDb();
  const { orgId } = job;
  const devices = await db.select({ id: meters.id, model: meters.model }).from(meters).where(eq(meters.orgId, orgId));
  const deviceIds = devices.map((m) => m.id);
  const models = [...new Set(devices.map((m) => m.model))];
  const gatewayIds = (await db.select({ id: gateways.id }).from(gateways).where(eq(gateways.orgId, orgId))).map((g) => g.id);
  const siteIds = (await db.select({ id: sites.id }).from(sites).where(eq(sites.orgId, orgId))).map((r) => r.id);
  const tariffIds = db.select({ id: tariffs.id }).from(tariffs).where(eq(tariffs.orgId, orgId));
  const memberIds = db.select({ id: orgMemberships.userId }).from(orgMemberships).where(eq(orgMemberships.orgId, orgId));

  const list: Section[] = [];
  // `only` for tables that hold secrets. A list of what may leave, so that a
  // column added to one of them tomorrow stays in until somebody adds it here.
  const add = <T extends MySqlTable>(name: string, table: T, where: SQL | undefined, only?: Array<keyof T["$inferSelect"] & string>) =>
    list.push({ name, rows: pages(table, where, only) });
  // inArray() of nothing is "false": an organisation without devices has none.
  const ofDevices = (column: MySqlColumn) => inArray(column, deviceIds);
  const ofHardware = (device: MySqlColumn, gateway: MySqlColumn) => or(inArray(device, deviceIds), inArray(gateway, gatewayIds));

  // Configuration first: it is small, and makes the rest readable.
  add("sites", sites, eq(sites.orgId, orgId));
  add("gateways", gateways, eq(gateways.orgId, orgId));
  add("devices", meters, eq(meters.orgId, orgId));
  add("deviceProfiles", deviceProfiles, or(eq(deviceProfiles.orgId, orgId), inArray(deviceProfiles.model, models)));
  add("deviceRegistrations", deviceRegistrations, eq(deviceRegistrations.orgId, orgId));
  add("users", users, or(eq(users.orgId, orgId), inArray(users.id, memberIds)), ["id", "email", "name", "role", "disabled", "createdAt"]);
  add("memberships", orgMemberships, eq(orgMemberships.orgId, orgId));
  add("apiKeys", apiKeys, eq(apiKeys.orgId, orgId), ["id", "name", "prefix", "role", "scopes", "createdBy", "createdAt", "expiresAt", "revokedAt", "lastUsedAt"]);
  // Not where they send to: a Telegram target carries the bot's token, and the
  // address of a webhook is often a secret in itself.
  add("webhookSubscriptions", webhookSubscriptions, eq(webhookSubscriptions.orgId, orgId), ["id", "name", "events", "enabled", "createdAt"]);
  add("notificationChannels", notificationChannels, eq(notificationChannels.orgId, orgId), ["id", "name", "type", "escalation", "enabled", "language", "createdAt"]);
  add("onCallShifts", onCallShifts, eq(onCallShifts.orgId, orgId));
  add("maintenanceWindows", maintenanceWindows, eq(maintenanceWindows.orgId, orgId));
  add("reportSchedules", reportSchedules, eq(reportSchedules.orgId, orgId));
  add("commissioningSignoffs", commissioningSignoffs, inArray(commissioningSignoffs.siteId, siteIds));
  // Energy management.
  add("emsSchedules", emsSchedules, ofDevices(emsSchedules.meterId));
  add("emsPeakShaving", emsPeakShaving, eq(emsPeakShaving.orgId, orgId));
  add("emsPlans", emsPlans, ofDevices(emsPlans.meterId));
  add("emsDeviceState", emsDeviceState, ofDevices(emsDeviceState.meterId));
  add("gridLimits", gridLimits, eq(gridLimits.orgId, orgId));
  add("curtailmentAssets", curtailmentAssets, ofDevices(curtailmentAssets.meterId));
  add("tariffs", tariffs, eq(tariffs.orgId, orgId));
  add("tariffPeriods", tariffPeriods, inArray(tariffPeriods.tariffId, tariffIds));
  add("tariffPrices", tariffPrices, inArray(tariffPrices.tariffId, tariffIds));
  add("batteryEconomics", batteryEconomics, ofDevices(batteryEconomics.meterId));
  add("batteryHealth", batteryHealth, ofDevices(batteryHealth.meterId));
  add("batteryCapacityEstimates", batteryCapacityEstimates, ofDevices(batteryCapacityEstimates.meterId));
  // What happened. The commands and the audit log are what a dispute is about:
  // who wrote what to which device, who changed what, and how it ended.
  add("alarmRules", alarmRules, eq(alarmRules.orgId, orgId));
  add("alarmSuppressions", alarmSuppressions, eq(alarmSuppressions.orgId, orgId));
  add("alarms", alarms, ofHardware(alarms.meterId, alarms.gatewayId));
  add("alarmNotifications", alarmNotifications, eq(alarmNotifications.orgId, orgId));
  add("stateChanges", stateChanges, ofDevices(stateChanges.meterId));
  add("commands", commands, eq(commands.orgId, orgId)); // of deleted devices too
  add("auditLog", auditLog, eq(auditLog.orgId, orgId));
  if (job.includeTelemetry && job.rangeFrom && job.rangeTo) {
    // Every column, not our idea of the interesting ones, and through the
    // store: that is where the measurements really are.
    list.push({ name: "telemetry", rows: getTelemetryStore().exportRaw(deviceIds, job.rangeFrom, job.rangeTo, PAGE) });
    // The quarters of an hour they are summarised in, for the time before the
    // oldest sample there still is.
    list.push({ name: "telemetrySummaries", rows: getTelemetryStore().exportSummaries(deviceIds, job.rangeFrom, job.rangeTo, PAGE) });
  }
  return list;
}

/** The archive, line by line. Counts the rows as they go by. */
async function* archive(job: DataExport, counts: Record<string, number>): AsyncGenerator<string> {
  const [org] = await getDb().select().from(orgs).where(eq(orgs.id, job.orgId)).limit(1);
  const range = job.rangeFrom && job.rangeTo ? { from: job.rangeFrom, to: job.rangeTo } : null;
  yield line({
    _export: job.id,
    _org: job.orgId,
    _orgName: org?.name ?? null,
    _generatedAt: new Date(),
    _includesTelemetry: job.includeTelemetry,
    _range: range,
  });
  for (const { name, rows } of await sectionsOf(job)) {
    counts[name] = 0;
    yield line({ _table: name, _rows: "streamed" });
    for await (const page of rows) {
      yield page.map(line).join("");
      counts[name] += page.length;
    }
    yield line({ _table: name, _rows: counts[name] });
  }
  yield line({ _export: job.id, _complete: true, _rows: counts });
}

const line = (row: unknown): string => `${JSON.stringify(row)}\n`;

/**
 * Build one export. Records the row counts, so that the recipient can verify
 * the file is complete rather than trust that one which opens is whole.
 */
export async function buildExport(exportId: number): Promise<void> {
  const db = getDb();
  const mine = eq(dataExports.id, exportId);
  const [job] = await db.select().from(dataExports).where(mine).limit(1);
  if (!job) return;
  await db.update(dataExports).set({ status: "running", startedAt: new Date() }).where(mine);

  const filePath = path.join(exportOutDir(), `org-${job.orgId}-export-${exportId}.ndjson`);
  const counts: Record<string, number> = {};
  try {
    // pipeline() waits for the disk: a year of measurements does not fit in memory.
    await pipeline(archive(job, counts), fs.createWriteStream(filePath, { encoding: "utf8" }));
    await db
      .update(dataExports)
      .set({
        status: "ready",
        filePath,
        sizeBytes: fs.statSync(filePath).size,
        rowCounts: counts,
        completedAt: new Date(),
        expiresAt: new Date(Date.now() + EXPORT_TTL_HOURS * 3_600_000),
      })
      .where(mine);
  } catch (e) {
    // A half-written archive is worse than none: it looks like data and is
    // not, so it goes rather than sitting there waiting to be trusted.
    fs.rmSync(filePath, { force: true });
    await db
      .update(dataExports)
      .set({ status: "failed", error: (e instanceof Error ? e.message : String(e)).slice(0, 500), completedAt: new Date() })
      .where(mine);
  }
}

/** Build pending exports, and clean up ones whose archive has aged out. */
export async function exportSweep(now: Date = new Date()): Promise<{ built: number; expired: number }> {
  const db = getDb();
  // One sweep runs at a time, and it builds what it starts. An export that is
  // "running" now was left behind by a process that ended, and would keep the
  // organisation from ever asking for another.
  await db
    .update(dataExports)
    .set({ status: "failed", error: "the server stopped while this was being built; request it again", completedAt: now })
    .where(eq(dataExports.status, "running"));
  const pending = await db
    .select({ id: dataExports.id })
    .from(dataExports)
    .where(eq(dataExports.status, "pending"))
    .orderBy(asc(dataExports.id))
    .limit(3);
  for (const p of pending) await buildExport(p.id);

  const stale = await db
    .select({ id: dataExports.id, filePath: dataExports.filePath })
    .from(dataExports)
    .where(and(eq(dataExports.status, "ready"), lte(dataExports.expiresAt, now)))
    .limit(50);
  for (const s of stale) {
    if (s.filePath) {
      try {
        fs.rmSync(s.filePath, { force: true });
      } catch (e) {
        console.warn("[export] could not remove expired archive:", e instanceof Error ? e.message : e);
      }
    }
    await db
      .update(dataExports)
      .set({ status: "expired", filePath: null, downloadToken: null, tokenExpiresAt: null })
      .where(eq(dataExports.id, s.id));
  }
  return { built: pending.length, expired: stale.length };
}

/** Resolve a download token to a readable archive, or null. */
export async function exportForToken(token: string, now: Date = new Date()) {
  if (!token || token.length !== 64) return null;
  const rows = await getDb()
    .select()
    .from(dataExports)
    .where(and(eq(dataExports.downloadToken, token), eq(dataExports.status, "ready"), gte(dataExports.tokenExpiresAt, now)))
    .limit(1);
  const row = rows[0];
  if (!row?.filePath || !fs.existsSync(row.filePath)) return null;
  return row;
}

let timer: NodeJS.Timeout | null = null;
export function startExportLoop(): void {
  if (timer) return;
  timer = setInterval(() => {
    // Leased: two replicas building the same export would race on one file
    // path and the loser would publish a truncated archive.
    withLease("data-export", () => exportSweep(), { holdForMs: 6 * 3_600_000 }).catch((e) =>
      console.warn("[export] sweep failed:", e instanceof Error ? e.message : e),
    );
  }, SWEEP_MS);
  timer.unref?.();
  console.log("[export] builder started");
}
