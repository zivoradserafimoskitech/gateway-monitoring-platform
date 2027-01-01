// Who has reported, and when.
//
// An UPDATE for every message would keep the database busy with nothing else:
// 8,000 devices that report every half a minute are 270 of them a second. So it
// is remembered here and written for many devices at a time, for each one at
// most once a minute.
import { inArray, sql } from "drizzle-orm";
import { gateways, meters } from "@db/schema";
import { getDb } from "../queries/connection";

const FLUSH_MS = 5_000;
const AT_ONCE = 500;
const ONCE_IN_MS = 60_000;
/** Who was heard longer ago than this, while the database was away, may be
 *  silent by now. */
const ONLINE_MS = 2 * 60_000;

class Seen {
  private readonly table: typeof meters | typeof gateways;
  /** By id, epoch ms. What is not written yet, and when it was the last time. */
  private readonly waiting = new Map<number, number>();
  private readonly written = new Map<number, number>();

  constructor(table: typeof meters | typeof gateways) {
    this.table = table;
  }

  mark(id: number, at: number): void {
    this.waiting.set(id, at);
  }

  async write(now: number): Promise<void> {
    const { table } = this;
    const due = [...this.waiting].filter(([id]) => now - (this.written.get(id) ?? 0) >= ONCE_IN_MS);
    for (let i = 0; i < due.length; i += AT_ONCE) {
      const some = due.slice(i, i + AT_ONCE);
      const ids = some.map(([id]) => id);
      const whens = some.map(([id, at]) => sql`WHEN ${id} THEN ${Math.floor(at / 1000)}`);
      const online = some.flatMap(([id, at]) => (now - at < ONLINE_MS ? [id] : []));
      await getDb()
        .update(table)
        .set({
          // Another replica may have heard it later.
          lastSeenAt: sql`GREATEST(COALESCE(${table.lastSeenAt}, FROM_UNIXTIME(0)), FROM_UNIXTIME(CASE ${table.id} ${sql.join(whens, sql` `)} END))`,
          ...(online.length > 0 ? { status: sql`IF(${inArray(table.id, online)}, 'online', ${table.status})` } : {}),
        })
        .where(inArray(table.id, ids));
      for (const [id, at] of some) {
        this.written.set(id, now);
        // One that was heard again in the meantime goes on waiting: otherwise a
        // device that reports once and no more would stay "offline".
        if (this.waiting.get(id) === at) this.waiting.delete(id);
      }
    }
  }
}

const seen = { meters: new Seen(meters), gateways: new Seen(gateways) };
let timer: NodeJS.Timeout | null = null;
let writing: Promise<void> | null = null;

/** Write what is due. Exported for tests, otherwise it happens by itself. */
export function writeSeen(now = Date.now()): Promise<void> {
  writing ??= Promise.all([seen.meters.write(now), seen.gateways.write(now)])
    .then(
      () => undefined,
      (err: unknown) => console.error("[liveness] not written, tried again:", err instanceof Error ? err.message : err),
    )
    .finally(() => (writing = null));
  return writing;
}

function mark(whom: Seen, id: number, at: number): void {
  whom.mark(id, at);
  if (timer) return;
  timer = setInterval(() => void writeSeen(), FLUSH_MS);
  timer.unref();
}

export const markMeterSeen = (id: number, at = Date.now()): void => mark(seen.meters, id, at);
export const markGatewaySeen = (id: number, at = Date.now()): void => mark(seen.gateways, id, at);
