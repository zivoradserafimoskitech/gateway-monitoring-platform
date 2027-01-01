// Single-writer leases, held in the database.
//
// The problem: docs/ha.md prescribes two app replicas, but the loops that
// COMMAND plant — the EMS controller, the Modbus poller, the OTA dispatcher —
// run on every replica, and each keeps its idempotency state in a module-level
// Map. Two replicas therefore each believe they are the only one writing
// setpoints, and the 5-minute duplicate-suppression window is per process.
//
// The fix does not need Redis. The report scheduler already proves the pattern:
// a conditional UPDATE that exactly one replica can win, using the database
// that is already a hard dependency. This generalises it into a lease.
//
// Semantics:
//   * A lease is held for `ttlMs` and must be renewed. A replica that dies
//     stops renewing, and another takes over once the lease expires — which is
//     the behaviour you want: control moves, it does not stop.
//   * Losing the lease is not an error. The loop simply skips this tick.
//   * A database that does not answer means NOT the leader. Failing closed is
//     right for control: its instructions come from that same database. The
//     poller, which only reads, asks for the difference (`leaseHeld`).
//
// Single-instance deployments are unaffected: the only replica always wins.
import { randomBytes } from "node:crypto";
import os from "node:os";
import { and, gte, ne, sql } from "drizzle-orm";
import { getDb } from "../queries/connection";
import { replicaHeartbeats } from "@db/schema";

/** Identifies this process for the lifetime of the process. */
export const HOLDER_ID = `${os.hostname()}:${process.pid}:${randomBytes(4).toString("hex")}`;

/** A replica that has not reported for this long no longer counts. */
export const HEARTBEAT_FRESH_MS = 3 * 60_000;

/** Is another replica running on this database? Each one reports once a minute
 *  (api/lib/observability.ts), whatever it does. */
export async function otherReplicasAlive(): Promise<boolean> {
  const rows = await getDb()
    .select({ holder: replicaHeartbeats.holder })
    .from(replicaHeartbeats)
    .where(
      and(ne(replicaHeartbeats.holder, HOLDER_ID), gte(replicaHeartbeats.updatedAt, new Date(Date.now() - HEARTBEAT_FRESH_MS))),
    )
    .limit(1);
  return rows.length > 0;
}

/** Default lease length. Renewal happens every tick, so this only has to
 *  outlast a slow tick — long enough to avoid flapping, short enough that a
 *  crashed replica hands over promptly. */
export const DEFAULT_TTL_MS = 90_000;

let ensured = false;
let standingDown = false;

async function ensureTable(): Promise<void> {
  if (ensured) return;
  await getDb().execute(
    sql.raw(`CREATE TABLE IF NOT EXISTS leader_leases (
      name varchar(64) NOT NULL PRIMARY KEY,
      holder varchar(128) NOT NULL,
      expires_at timestamp NOT NULL
    )`),
  );
  ensured = true;
}

function affected(res: unknown): number {
  // mysql2 returns [ResultSetHeader, fields]; drizzle passes it through.
  const head = Array.isArray(res) ? res[0] : res;
  return Number((head as { affectedRows?: number } | undefined)?.affectedRows ?? 0);
}

/** Who has a lease: this process, another one, or it cannot be told, because
 *  the database does not answer. */
export type Held = "here" | "elsewhere" | "unknown";

/**
 * Try to take or renew `name`.
 *
 * Two statements rather than one INSERT ... ON DUPLICATE KEY UPDATE, because
 * the condition ("mine, or expired") has to be evaluated against the stored
 * row, and MySQL's ODKU cannot express that without clobbering another live
 * holder's lease.
 */
export async function acquireLease(name: string, ttlMs: number = DEFAULT_TTL_MS): Promise<Held> {
  if (standingDown) return "elsewhere";
  try {
    await ensureTable();
    const db = getDb();
    // By the database's clock on both sides: with each replica's own, one that
    // is a few minutes off would lead alongside the other.
    const expires = sql`TIMESTAMPADD(SECOND, ${Math.ceil(ttlMs / 1000)}, CURRENT_TIMESTAMP)`;

    // First writer creates the row and is the leader by definition.
    const created = await db.execute(
      sql`INSERT IGNORE INTO leader_leases (name, holder, expires_at) VALUES (${name}, ${HOLDER_ID}, ${expires})`,
    );
    if (affected(created) === 1) return "here";

    // Otherwise: renew if it is already ours, or take it if it has lapsed.
    const taken = await db.execute(
      sql`UPDATE leader_leases SET holder = ${HOLDER_ID}, expires_at = ${expires}
          WHERE name = ${name} AND (holder = ${HOLDER_ID} OR expires_at < CURRENT_TIMESTAMP)`,
    );
    return affected(taken) === 1 ? "here" : "elsewhere";
  } catch (err) {
    console.warn(`[leader] lease '${name}' cannot be asked for:`, err instanceof Error ? err.message : err);
    return "unknown";
  }
}

/**
 * This process is ending: give up every lease and take no new one. Another
 * replica, or this one started anew, then acts at once — waiting for the leases
 * to run out would leave batteries without control for up to two minutes at
 * every deployment.
 */
export async function standDown(): Promise<void> {
  standingDown = true;
  try {
    await getDb().execute(sql`DELETE FROM leader_leases WHERE holder = ${HOLDER_ID}`);
  } catch {
    // Best effort: they expire on their own.
  }
}

export interface LeaseOptions {
  ttlMs?: number;
  /**
   * Keep the lease for as long as `fn` takes, up to this limit. For work that
   * may take hours, like writing an export. Not for control: a controller that
   * hangs has to lose its lease, so that another replica takes over.
   */
  holdForMs?: number;
}

const running = new Set<string>();

/**
 * Run `fn` only while holding `name`; otherwise skip this tick. Also skipped
 * while the previous run is still going on in this process, which the lease
 * itself would allow.
 */
export async function withLease<T>(
  name: string,
  fn: () => Promise<T>,
  { ttlMs = DEFAULT_TTL_MS, holdForMs = 0 }: LeaseOptions = {},
): Promise<T | undefined> {
  if (running.has(name)) return undefined;
  running.add(name);
  let renewal: NodeJS.Timeout | undefined;
  try {
    if (!(await hasLease(name, ttlMs))) return undefined;
    if (holdForMs > 0) {
      const until = Date.now() + holdForMs;
      renewal = setInterval(() => {
        if (Date.now() < until) void hasLease(name, ttlMs);
      }, ttlMs / 3);
      renewal.unref();
    }
    return await fn();
  } finally {
    clearInterval(renewal);
    running.delete(name);
  }
}

/**
 * Who acts as the single one for `name`?
 *
 * For loops that manage long-lived resources (the poller's per-device timers)
 * rather than doing discrete work per tick, and so need to know the answer
 * without wrapping a callback.
 *
 * LEADER_LEASES=off opts a deployment out entirely — every replica acts. For
 * a single instance the lease is a round trip per tick that buys nothing.
 */
export async function leaseHeld(name: string, ttlMs: number = DEFAULT_TTL_MS): Promise<Held> {
  if (process.env.LEADER_LEASES === "off") return "here";
  return acquireLease(name, ttlMs);
}

/** May this process act? */
export const hasLease = async (name: string, ttlMs: number = DEFAULT_TTL_MS): Promise<boolean> => (await leaseHeld(name, ttlMs)) === "here";
