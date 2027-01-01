// Frames from a transparent (C30) gateway: Modbus RTU as it was on the bus.
//
// The answer to a read does not say which registers it holds. It is attributed
//  (a) to the request it answers (c30-bus.ts), which names them;
//  (b) when nobody has asked, because the module reads its bus by itself, to
//      the one block of the device's registers that has its length;
//  (c) otherwise to nothing. Missing data can be read again; data decoded at
//      the wrong address ends up on an invoice.
import { eq } from "drizzle-orm";
import type { RegisterDef } from "@contracts/modbus";
import type { Problem } from "@contracts/uplink";
import { meters } from "@db/schema";
import type { C30Request, Gateway, Meter } from "@db/schema";
import { fleet, profileOf } from "../ingest/fleet";
import { deviceFor } from "../ingest/provision";
import { takeIn } from "../ingest/take-in";
import { buildBlocks, decodeRegisters, mapForUnit, parseResponse } from "../modbus";
import { getDb } from "../queries/connection";
import type { Decoded } from "../telemetry/types";
import { pump, takeAnswer, takeBatch } from "./c30-bus";

/** A setpoint that is read back to check it has one or two. */
const FEW_REGISTERS = 4;

export interface FrameResult {
  decoded: boolean;
  /** The device refused: Modbus exception code. */
  exception?: number;
  problem?: Pick<Problem, "reason" | "address">;
}

export async function handleC30Frame(gateway: Gateway, frame: Buffer, arrived = Date.now()): Promise<FrameResult> {
  const parsed = parseResponse(frame);
  if (!parsed) return { decoded: false, problem: { reason: "damaged" } };
  let request: C30Request | null = null;
  try {
    request = await takeAnswer(gateway.id, parsed);
  } catch (err) {
    // The database is away, so what this answers cannot be looked up. Nothing
    // has been asked since then either; what comes now, the module has read by
    // itself. Only a short answer could still be to a setpoint.
    if ((parsed.data?.length ?? 0) <= FEW_REGISTERS * 2) throw err;
  }
  if (request) {
    // The bus is free: what waits goes out while this answer is being stored.
    void pump(gateway.id).catch((err) => console.error("[c30] sending the next request failed:", err));
    if (request.kind === "read" || request.kind === "poll") {
      if (request.batch !== null) await storeC30Sample(request.batch);
      else await storeAnswers([request]); // came late: its sample has been stored
    }
    return { decoded: parsed.exception === undefined, exception: parsed.exception };
  }
  const { data, functionCode, slave: address } = parsed;
  if (parsed.exception !== undefined || data === undefined || (functionCode !== 3 && functionCode !== 4)) {
    return { decoded: false, exception: parsed.exception };
  }

  const device = await deviceFor(gateway, address);
  if (!device) return { decoded: false };
  const blocks = buildBlocks(await registersOf(device)).filter((b) => b.functionCode === functionCode && b.words * 2 === data.length);
  if (blocks.length !== 1) return { decoded: false, problem: { reason: blocks.length > 1 ? "ambiguous" : "noMatch", address } };
  noteSelfReport(device);
  await takeIn(device, decodeRegisters(blocks[0].defs, data, blocks[0].start), arrived, { hex: data.toString("hex") });
  return { decoded: true };
}

const registersOf = async (device: Meter): Promise<RegisterDef[]> => mapForUnit((await profileOf(device.model))?.registers ?? [], device);

/** What the answers to some requests say together. */
async function storeAnswers(rows: C30Request[]): Promise<void> {
  const answered = rows.filter((r) => (r.status === "done" && r.response) || r.status === "refused");
  const device = (await fleet()).devices.get(answered[0]?.meterId ?? 0);
  if (!device) return; // deleted meanwhile, or nothing came
  const registers = await registersOf(device);
  const all: Decoded = { values: {}, rejected: {} };
  for (const r of answered) {
    if (r.status === "refused") {
      const asked = registers.filter((d) => d.functionCode === r.fc && d.address >= r.start && d.address < r.start + r.quantity);
      for (const d of asked) all.rejected[d.key] = ["refused", null];
      continue;
    }
    const part = decodeRegisters(registers.filter((d) => d.functionCode === r.fc), Buffer.from(r.response!, "hex"), r.start);
    Object.assign(all.values, part.values);
    Object.assign(all.rejected, part.rejected);
  }
  const done = answered.filter((r) => r.status === "done");
  await takeIn(device, all, answered.at(-1)!.doneAt?.getTime() ?? Date.now(), done.length > 0 ? { hex: done.map((r) => r.response) } : undefined);
}

/** Store what a batch of reads has brought, as one sample. */
export async function storeC30Sample(batch: string): Promise<void> {
  const rows = await takeBatch(batch);
  if (rows) await storeAnswers(rows);
}

const selfReportNoted = new Map<number, number>();

/** Remember that the module sends by itself, so that it is not polled too. */
function noteSelfReport(device: Meter): void {
  const now = Date.now();
  if (now - (selfReportNoted.get(device.id) ?? 0) < 60_000) return;
  selfReportNoted.set(device.id, now);
  getDb()
    .update(meters)
    .set({ selfReportedAt: new Date(now) })
    .where(eq(meters.id, device.id))
    .catch((err: unknown) => console.warn(`[c30] not noted that ${device.name} reports by itself:`, err instanceof Error ? err.message : err));
}
