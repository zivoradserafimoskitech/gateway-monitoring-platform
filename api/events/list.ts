// What has happened, as one list, the newest first. Changes of states, alarms
// and commands each have a table of their own: a page holds the newest of each,
// put together.
//
// Things that happen in the same millisecond still have one order, and every
// event its place in it: a page goes on exactly where the one before it ended,
// whatever has been added meanwhile.
import { and, desc, eq, gte, inArray, isNotNull, lt, lte, or, type SQL } from "drizzle-orm";
import { unionAll, type MySqlColumn, type MySqlTable } from "drizzle-orm/mysql-core";
import { sourceOf } from "@contracts/ems";
import type { EventKind, PlantEvent } from "@contracts/events";
import { METRIC_NAMES, metricUnit } from "@contracts/metric-names";
import { comeAndGone } from "@contracts/profiles";
import { alarms, commands, gateways, meters, orgs, sites, stateChanges, users } from "@db/schema";
import type { Command, StateRow } from "@db/schema";
import { alarmsAbout, alarmSiteId, newestAlarms, type LocatedAlarm } from "../alarms/located";
import { controllableForModel, REFUSED } from "../control/execute";
import { fleet } from "../ingest/fleet";
import { isSuper, type Caller } from "../lib/org-scope";
import { getDb } from "../queries/connection";
import { hardwareOf } from "../sites/places";

/** What comes later of two things in one moment has the higher number: a state
 *  is what an alarm is raised about, and a command may answer both. */
const STATE = 0;
const RAISED = 1;
const ACKNOWLEDGED = 2;
const ENDED = 3;
const COMMAND = 4;

export interface Cursor {
  at: number;
  rank: number;
  id: number;
}

export function asCursor(text: string): Cursor | null {
  const m = /^(\d{1,14})_([0-4])_(\d{1,15})$/.exec(text);
  return m && { at: Number(m[1]), rank: Number(m[2]), id: Number(m[3]) };
}

export interface Asked {
  kinds: readonly EventKind[];
  siteId?: number;
  meterId?: number;
  /** From here on, and before there. */
  from?: Date;
  to?: Date;
  /** Only what was before this one. */
  cursor?: Cursor | null;
  limit: number;
}

type CommandRow = Command & { person: string | null; gatewayName: string | null; orgName: string | null };

type Found = { at: Date; id: number } & (
  | { rank: typeof STATE; row: StateRow }
  | { rank: typeof RAISED | typeof ACKNOWLEDGED | typeof ENDED; row: LocatedAlarm }
  | { rank: typeof COMMAND; row: CommandRow }
);

const latestFirst = (a: { at: Date; id: number }, b: { at: Date; id: number }): number => b.at.getTime() - a.at.getTime() || b.id - a.id;

interface Log {
  table: MySqlTable;
  id: MySqlColumn;
  meterId: MySqlColumn;
  at: MySqlColumn;
}
const STATES: Log = { table: stateChanges, id: stateChanges.id, meterId: stateChanges.meterId, at: stateChanges.at };
const COMMANDS: Log = { table: commands, id: commands.id, meterId: commands.meterId, at: commands.createdAt };

const DEVICES_IN_A_STATEMENT = 100;

/** The ids of the newest rows. When it is about some devices, each is asked for
 *  its own newest ones, for which there is an index. */
async function newest({ table, id, meterId, at }: Log, devices: number[] | null, where: SQL | undefined, limit: number): Promise<number[]> {
  const rows = (of?: SQL) =>
    getDb()
      .select({ id, at })
      .from(table)
      .where(and(of, where))
      .orderBy(desc(at), desc(id))
      .limit(limit);
  const found: unknown[] = [];
  if (!devices) found.push(...(await rows()));
  for (let i = 0; i < (devices?.length ?? 0); i += DEVICES_IN_A_STATEMENT) {
    const [first, second, ...others] = devices!.slice(i, i + DEVICES_IN_A_STATEMENT).map((d) => rows(eq(meterId, d)));
    found.push(...(await (second ? unionAll(first, second, ...others).orderBy(desc(at), desc(id)).limit(limit) : first)));
  }
  return (found as Array<{ id: number; at: Date }>).sort(latestFirst).slice(0, limit).map((r) => r.id);
}

/** Whether somebody may see that site or device has been asked before. */
export async function events(user: Caller | null, asked: Asked): Promise<{ events: PlantEvent[]; next: string | null }> {
  const { kinds, siteId, meterId, from, to, cursor, limit } = asked;
  const db = getDb();
  const enough = limit + 1; // one more, to know whether there are any more
  const orgId = isSuper(user) ? undefined : (user!.orgId ?? -1);
  const hardware = await hardwareOf({ orgId, siteId, meterId });

  const then = cursor ? new Date(cursor.at) : undefined;
  const before = (rank: number, at: MySqlColumn, id: MySqlColumn): SQL | undefined =>
    !cursor || !then ? undefined : rank < cursor.rank ? lte(at, then) : rank > cursor.rank ? lt(at, then) : or(lt(at, then), and(eq(at, then), lt(id, cursor.id)));
  const during = (rank: number, at: MySqlColumn, id: MySqlColumn): SQL | undefined =>
    and(from && gte(at, from), to && lt(at, to), before(rank, at, id));

  const states = async (): Promise<Found[]> => {
    const ids = await newest(STATES, hardware && hardware.devices, during(STATE, stateChanges.at, stateChanges.id), enough);
    if (ids.length === 0) return [];
    const rows = await db.select().from(stateChanges).where(inArray(stateChanges.id, ids));
    return rows.map((row) => ({ rank: STATE, at: row.at, id: row.id, row }));
  };

  // For a device also those about its gateway: when that has stopped, so has
  // what the platform knows of the device.
  const alarmsThat = async (rank: 1 | 2 | 3, when: "triggeredAt" | "acknowledgedAt" | "resolvedAt"): Promise<Found[]> => {
    const rows = await newestAlarms(and(alarmsAbout(hardware), isNotNull(alarms[when]), during(rank, alarms[when], alarms.id)), enough, when);
    return rows.map((row) => ({ rank, at: row.alarm[when]!, id: row.alarm.id, row }));
  };

  const given = async (automatic: boolean): Promise<Found[]> => {
    // Of the organisation rather than of its devices: some have been deleted.
    const some = meterId !== undefined || siteId !== undefined;
    const where = and(
      some || orgId === undefined ? undefined : eq(commands.orgId, orgId),
      eq(commands.automatic, automatic),
      inArray(commands.kind, ["control", "stop", "release"]),
      during(COMMAND, commands.createdAt, commands.id),
    );
    const ids = await newest(COMMANDS, some && hardware ? hardware.devices : null, where, enough);
    if (ids.length === 0) return [];
    const rows = await db
      .select({ command: commands, person: users.name, gatewayName: gateways.name, orgName: orgs.name })
      .from(commands)
      .leftJoin(users, eq(users.id, commands.userId))
      .leftJoin(gateways, eq(gateways.id, commands.gatewayId))
      .leftJoin(orgs, eq(orgs.id, commands.orgId))
      .where(inArray(commands.id, ids));
    return rows.map(({ command, ...names }) => ({ rank: COMMAND, at: command.createdAt, id: command.id, row: { ...command, ...names } }));
  };

  const found = await Promise.all([
    ...(kinds.includes("state") ? [states()] : []),
    ...(kinds.includes("alarm") ? [alarmsThat(RAISED, "triggeredAt"), alarmsThat(ACKNOWLEDGED, "acknowledgedAt"), alarmsThat(ENDED, "resolvedAt")] : []),
    ...(kinds.includes("command") ? [given(false)] : []),
    ...(kinds.includes("automatic") ? [given(true)] : []),
  ]);
  const all = found.flat().sort((a, b) => b.at.getTime() - a.at.getTime() || b.rank - a.rank || b.id - a.id);
  const page = all.slice(0, limit);
  return { events: await described(page), next: all.length > limit ? idOf(page.at(-1)!) : null };
}

const idOf = ({ at, rank, id }: Found): string => `${at.getTime()}_${rank}_${id}`;

/** With names and words instead of numbers. */
async function described(page: Found[]): Promise<PlantEvent[]> {
  const ids = page.flatMap((f) => (f.rank === STATE || f.rank === COMMAND ? (f.row.meterId ?? []) : []));
  const rows =
    ids.length === 0
      ? []
      : await getDb()
          .select({ device: meters, gatewayName: gateways.name, site: sites, orgName: orgs.name })
          .from(meters)
          .leftJoin(gateways, eq(gateways.id, meters.gatewayId))
          .leftJoin(sites, eq(sites.id, alarmSiteId))
          .leftJoin(orgs, eq(orgs.id, meters.orgId))
          .where(inArray(meters.id, [...new Set(ids)]));
  const devices = new Map(rows.map((r) => [r.device.id, r]));
  const { profiles, gateways: known } = await fleet();
  const models = new Set(page.flatMap((f) => (f.rank === COMMAND ? (devices.get(f.row.meterId ?? -1)?.device.model ?? []) : [])));
  const settable = new Map(await Promise.all([...models].map(async (m) => [m, await controllableForModel(m)] as const)));

  const named = <T>(id: number | null, name: string | null | undefined, more: T) => (id === null || name == null ? null : { id, name, ...more });
  // Devices that are asked directly hang off a row that is no gateway at all.
  const direct = new Set([...known.values()].filter((g) => g.transport === "tcp").map((g) => g.id));
  const through = (id: number | null, name: string | null | undefined) => (id !== null && direct.has(id) ? null : named(id, name, {}));
  return page.map((f): PlantEvent => {
    const common = { id: idOf(f), at: f.at };
    if (f.rank === STATE || f.rank === COMMAND) {
      const at = devices.get(f.row.meterId ?? -1);
      const profile = profiles.get(at?.device.model ?? "");
      const nameOf = (key: string) => METRIC_NAMES[key] ?? profile?.quantities.find((q) => q.key === key)?.label ?? key;
      const where = {
        device: f.row.meterId === null ? null : { id: f.row.meterId, name: at?.device.name ?? null },
        gateway: through(at?.device.gatewayId ?? null, at?.gatewayName),
        site: named(at?.site?.id ?? null, at?.site?.name, { timezone: at?.site?.timezone ?? "UTC" }),
        organization: named(at?.device.orgId ?? null, at?.orgName, {}),
      };
      if (f.rank === STATE) {
        const { metric, was, value, tooMany } = f.row;
        const def = profile?.states[metric];
        const what = { type: "state" as const, metric, name: nameOf(metric), was, value, bits: def?.bits === true, ...(def ? comeAndGone(def, was, value) : { come: [], gone: [] }), tooMany };
        return { ...common, kind: "state", ...where, what, by: null };
      }
      const { automatic, kind, controlKey, controlValue, origin, reason, result, person: by, gatewayId, gatewayName, orgId, orgName } = f.row;
      const here = at ? where : { ...where, gateway: through(gatewayId, gatewayName), organization: named(orgId, orgName, {}) };
      const key = controlKey ?? "";
      const unit = settable.get(at?.device.model ?? "")?.[key]?.unit ?? metricUnit(key);
      const outcome = result?.startsWith(REFUSED) ? { status: "refused" as const, detail: result.slice(REFUSED.length) } : { status: f.row.status, detail: result };
      return {
        ...common,
        kind: automatic ? "automatic" : "command",
        ...here,
        what:
          kind === "stop" || kind === "release"
            ? { type: kind, reason, ...outcome }
            : { type: "command", key, name: nameOf(key), value: controlValue ?? 0, unit, source: sourceOf(origin), ...outcome },
        by,
      };
    }
    const { alarm, meterName, gatewayName, siteId, siteName, timezone, orgId, orgName, acknowledgedByName, resolvedByName } = f.row;
    const type = f.rank === RAISED ? "raised" : f.rank === ACKNOWLEDGED ? "acknowledged" : alarm.resolvedBy === null ? "over" : "closed";
    return {
      ...common,
      kind: "alarm",
      device: alarm.meterId === null ? null : { id: alarm.meterId, name: meterName },
      gateway: through(alarm.gatewayId, gatewayName),
      site: named(siteId, siteName, { timezone: timezone ?? "UTC" }),
      organization: named(orgId, orgName, {}),
      what: { type, alarmId: alarm.id, severity: alarm.severity, message: alarm.message, suppressed: type === "raised" ? alarm.suppressedReason : null },
      by: type === "acknowledged" ? acknowledgedByName : type === "closed" ? resolvedByName : null,
    };
  });
}
