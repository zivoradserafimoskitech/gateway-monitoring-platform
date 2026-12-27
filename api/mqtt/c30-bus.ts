// Talking to devices behind a transparent (C30) gateway.
//
// The gateway passes bytes between MQTT and an RS-485 bus. The bus carries one
// request at a time, and the answer to a read does not say which registers it
// holds. So every request is a row in c30_requests: it waits its turn there,
// is open until its answer has come or cannot come any more, and whichever
// replica receives the answer finds the request it belongs to.
//
// The rule behind all of it: an answer that could belong to two requests is
// never guessed at. Missing data can be read again; a voltage stored as an
// energy counter ends up on an invoice.
import { randomBytes } from "node:crypto";
import { and, asc, eq, gt, inArray, isNotNull, lt, or, sql } from "drizzle-orm";
import { c30Requests, commands, gateways, meters } from "@db/schema";
import type { C30Request, Gateway } from "@db/schema";
import { downlinkTopic } from "@contracts/topics";
import { getDb } from "../queries/connection";
import { isDuplicateKey } from "../queries/errors";
import { buildReadRequest, buildWriteRequest, busAddress, type ParsedResponse, type DeviceAddress } from "../modbus";
import type { ModbusUnit } from "../lib/modbus-tcp";
import { publishDownlink } from "./publish";

/** How long a device may take to answer, the mobile network included. */
const ANSWER_MS = Math.max(500, parseInt(process.env.C30_ANSWER_TIMEOUT_MS || "6000", 10) || 6000);
/** After this long, an answer to a request that was given up cannot come. */
const LATE_MS = 5 * ANSWER_MS;
/** What waited this long for the bus is not sent any more. */
const SEND_WITHIN_MS = 30_000;

export type RequestKind = "write" | "verify" | "read" | "poll";
/** Setpoints first, then what a person is waiting for, then the schedule. */
const PRIORITY: Record<RequestKind, number> = { write: 0, verify: 0, read: 1, poll: 2 };

export interface NewRequest {
  gatewayId: number;
  meterId: number | null;
  kind: RequestKind;
  slave: number;
  fc: 3 | 4 | 6 | 16;
  start: number;
  quantity: number;
  /** What to write (fc 6 and 16). */
  words?: number[];
  commandId?: number;
}

const isRead = (r: Pick<C30Request, "fc">): boolean => r.fc === 3 || r.fc === 4;

/**
 * Put requests in the queue, in this order; `pump` sends them. The answers to
 * the requests of one batch are stored together, as one sample.
 */
export async function enqueue(requests: NewRequest[], opts: { batch?: boolean } = {}): Promise<{ ids: number[]; batch: string | null }> {
  const now = Date.now();
  const batch = opts.batch ? randomBytes(12).toString("hex") : null;
  const inserted = await getDb()
    .insert(c30Requests)
    .values(
      requests.map(({ words, ...r }) => ({
        ...r,
        batch,
        priority: PRIORITY[r.kind],
        frame: (r.fc === 3 || r.fc === 4
          ? buildReadRequest(r.slave, r.fc, r.start, r.quantity)
          : buildWriteRequest(r.slave, r.fc, r.start, words ?? [])
        ).toString("hex"),
        status: "queued",
        createdAt: new Date(now),
        sendBy: new Date(now + SEND_WITHIN_MS),
      })),
    )
    .$returningId();
  return { ids: inserted.map((r) => r.id), batch };
}

interface Outcome {
  status: "done" | "refused" | "timeout" | "failed";
  response?: string;
  error?: string;
}

/** Close a request. False when something else was faster. */
async function finish(row: C30Request, outcome: Outcome): Promise<boolean> {
  const db = getDb();
  const error = outcome.error?.slice(0, 255) ?? null;
  const [res] = await db
    .update(c30Requests)
    .set({ status: outcome.status, response: outcome.response ?? null, error, inflightGateway: null, doneAt: new Date() })
    .where(and(eq(c30Requests.id, row.id), eq(c30Requests.status, row.status)));
  if (res.affectedRows !== 1) return false;
  Object.assign(row, { ...outcome, error, doneAt: new Date() });
  if (row.commandId !== null) {
    const answered = outcome.status === "done" || outcome.status === "refused";
    await db
      .update(commands)
      .set({ status: outcome.status === "done" ? "ok" : "failed", result: error, ...(answered ? { respondedAt: new Date() } : {}) })
      .where(eq(commands.id, row.commandId));
  }
  // A device that does not answer is not asked for the rest of the sample.
  if (row.batch !== null && (outcome.status === "timeout" || outcome.status === "failed")) {
    const rest = await db
      .select()
      .from(c30Requests)
      .where(and(eq(c30Requests.batch, row.batch), eq(c30Requests.status, "queued")))
      .limit(1);
    if (rest[0]) await finish(rest[0], { status: "failed", error: error ?? "not sent" });
  }
  return true;
}

/** The answer to `a` would also be taken for the answer to `b`, and mean
 *  something else there. (A write is answered with its address.) */
const confusable = (a: C30Request, b: C30Request): boolean =>
  isRead(a) && a.slave === b.slave && a.fc === b.fc && a.quantity === b.quantity && a.start !== b.start;

/** Does this write put a device to rest? */
const writesZero = (r: C30Request): boolean => /^0*$/.test(r.fc === 6 ? r.frame.slice(8, 12) : r.frame.slice(14, -4));

/** Why a request that is next must not be sent after all. */
async function objection(r: C30Request): Promise<string | null> {
  if (r.sendBy.getTime() < Date.now()) return "the bus was busy — not sent";
  // A setpoint may have been waiting while somebody pressed the emergency stop.
  if (r.kind !== "write" || r.meterId === null || writesZero(r)) return null;
  const [m] = await getDb().select({ at: meters.controlLockedAt }).from(meters).where(eq(meters.id, r.meterId)).limit(1);
  return m?.at ? "the device is under an emergency stop — not sent" : null;
}

/**
 * Send what is next on this gateway's bus, unless something is under way. Any
 * replica may call it at any time: inflight_gateway is unique, so one wins.
 */
export async function pump(gatewayId: number): Promise<void> {
  const db = getDb();
  for (;;) {
    const now = Date.now();
    const rows = await db
      .select()
      .from(c30Requests)
      .where(
        and(
          eq(c30Requests.gatewayId, gatewayId),
          or(
            inArray(c30Requests.status, ["queued", "sent"]),
            and(eq(c30Requests.status, "timeout"), gt(c30Requests.sentAt, new Date(now - LATE_MS))),
          ),
        ),
      )
      .orderBy(asc(c30Requests.priority), asc(c30Requests.id));

    const open = rows.find((r) => r.status === "sent");
    if (open) {
      if (open.answerBy && open.answerBy.getTime() > now) return;
      await finish(open, { status: "timeout", error: "no answer from the device" });
      continue;
    }
    // While an answer may still be on its way, nothing goes out that it could
    // be mistaken for.
    const late = rows.filter((r) => r.status === "timeout");
    const next = rows.find((r) => r.status === "queued" && !late.some((l) => confusable(l, r)));
    if (!next) return;
    const [gateway] = await db.select().from(gateways).where(eq(gateways.id, gatewayId)).limit(1);
    const problem = gateway ? await objection(next) : "the gateway no longer exists";
    if (problem) {
      await finish(next, { status: "failed", error: problem });
      continue;
    }

    const sent = { status: "sent", inflightGateway: gatewayId, sentAt: new Date(now), answerBy: new Date(now + ANSWER_MS) };
    try {
      const [res] = await db
        .update(c30Requests)
        .set(sent)
        .where(and(eq(c30Requests.id, next.id), eq(c30Requests.status, "queued")));
      if (res.affectedRows !== 1) continue;
    } catch (err) {
      if (isDuplicateKey(err)) return; // another replica has just sent something
      throw err;
    }
    Object.assign(next, sent);
    try {
      await publishDownlink(downlinkTopic(gateway.uid), Buffer.from(next.frame, "hex"), "the request", Math.ceil(ANSWER_MS / 1000));
      return;
    } catch (err) {
      await finish(next, { status: "failed", error: err instanceof Error ? err.message : String(err) });
    }
  }
}

/** Does this frame answer the request, as far as a frame can tell? */
function answers(row: C30Request, parsed: ParsedResponse): boolean {
  if (parsed.slave !== row.slave || parsed.functionCode !== row.fc) return false;
  if (parsed.exception !== undefined) return true;
  return isRead(row) ? parsed.data?.length === row.quantity * 2 : parsed.echo?.address === row.start;
}

const EXCEPTIONS: Record<number, string> = {
  1: "function not supported",
  2: "no such register",
  3: "value not accepted",
  4: "device failure",
  6: "device busy",
};

/**
 * Attribute an uplink frame to the request it answers, and close that request.
 * Null when it answers none.
 */
export async function takeAnswer(gatewayId: number, parsed: ParsedResponse): Promise<C30Request | null> {
  const outcome: Outcome =
    parsed.exception === undefined
      ? { status: "done", response: parsed.data?.toString("hex") ?? "" }
      : {
          status: "refused",
          response: String(parsed.exception),
          error: `the device refused it: Modbus exception ${parsed.exception} (${EXCEPTIONS[parsed.exception] ?? "unknown"})`,
        };
  const rows = await getDb()
    .select()
    .from(c30Requests)
    .where(
      or(
        eq(c30Requests.inflightGateway, gatewayId),
        // Given up already. Nothing that could be mistaken for it has been sent
        // since, so its answer is as good as one in time.
        and(
          eq(c30Requests.gatewayId, gatewayId),
          eq(c30Requests.status, "timeout"),
          gt(c30Requests.sentAt, new Date(Date.now() - LATE_MS)),
        ),
      ),
    )
    .orderBy(sql`${c30Requests.inflightGateway} is null`, asc(c30Requests.id));
  for (const row of rows) {
    if (answers(row, parsed) && (await finish(row, outcome))) return row;
  }
  return null;
}

/**
 * The requests of a batch that has ended, once: the caller stores them as a
 * sample. Null while something of it is open, or when it has been taken.
 */
export async function takeBatch(batch: string): Promise<C30Request[] | null> {
  const db = getDb();
  const rows = await db.select().from(c30Requests).where(eq(c30Requests.batch, batch)).orderBy(asc(c30Requests.id));
  if (rows.length === 0 || rows.some((r) => r.status === "queued" || r.status === "sent")) return null;
  const [res] = await db.update(c30Requests).set({ batch: null }).where(eq(c30Requests.batch, batch));
  return res.affectedRows > 0 ? rows : null;
}

/** Batches with nothing open: ended by a timeout, or by an answer whose
 *  replica stopped before it could store them. */
export async function endedBatches(): Promise<string[]> {
  const rows = await getDb()
    .select({ batch: c30Requests.batch })
    .from(c30Requests)
    .where(isNotNull(c30Requests.batch))
    .groupBy(c30Requests.batch)
    .having(sql`sum(${c30Requests.status} in ('queued', 'sent')) = 0`);
  return rows.map((r) => r.batch!);
}

/** Wait until these requests have ended, whichever replica gets the answers. */
export async function ended(ids: number[], timeoutMs = SEND_WITHIN_MS + ANSWER_MS): Promise<C30Request[]> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const rows = await getDb().select().from(c30Requests).where(inArray(c30Requests.id, ids)).orderBy(asc(c30Requests.id));
    const open = rows.filter((r) => r.status === "queued" || r.status === "sent");
    if (open.length === 0 || Date.now() > until) return rows;
    for (const id of new Set(open.map((r) => r.gatewayId))) await pump(id);
    await new Promise((r) => setTimeout(r, 200));
  }
}

/**
 * Work with one device behind a gateway the way `withModbus` does with one on
 * the network. Requests to other devices may come in between.
 */
export async function withC30<T>(
  gateway: Gateway,
  meter: DeviceAddress & { id: number | null },
  fn: (unit: ModbusUnit) => Promise<T>,
): Promise<T> {
  const request = async (r: Pick<NewRequest, "kind" | "fc" | "start" | "quantity" | "words">): Promise<string> => {
    const { ids } = await enqueue([{ ...r, gatewayId: gateway.id, meterId: meter.id, slave: busAddress(meter) }]);
    const [row] = await ended(ids);
    if (row?.status === "done") return row.response ?? "";
    const err = new Error(row?.status === "timeout" ? "Timed out" : (row?.error ?? "the request was not sent"));
    throw Object.assign(err, row?.status === "refused" ? { modbusCode: Number(row.response) } : {});
  };
  return fn({
    read: async (fc, start, quantity) => Buffer.from(await request({ kind: "verify", fc, start, quantity }), "hex"),
    write: async (fc, start, words) => void (await request({ kind: "write", fc, start, quantity: words.length, words })),
  });
}

/** Gateways with something open or waiting. */
export async function busyGateways(): Promise<number[]> {
  const rows = await getDb()
    .selectDistinct({ id: c30Requests.gatewayId })
    .from(c30Requests)
    .where(inArray(c30Requests.status, ["queued", "sent"]));
  return rows.map((r) => r.id);
}

export async function forgetOldRequests(): Promise<void> {
  await getDb()
    .delete(c30Requests)
    .where(
      and(
        inArray(c30Requests.status, ["done", "refused", "timeout", "failed"]),
        lt(c30Requests.createdAt, new Date(Date.now() - 60 * 60_000)),
      ),
    )
    .limit(5000);
}
