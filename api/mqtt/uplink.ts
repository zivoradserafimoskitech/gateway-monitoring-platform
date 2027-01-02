// A message from a gateway: whom it is from, and what is in it.
import type { Problem } from "@contracts/uplink";
import type { Gateway, Meter } from "@db/schema";
import { clockOf, noteProblem } from "../ingest/condition";
import { fleet, type Profile } from "../ingest/fleet";
import { decodeJson, readingsIn } from "../ingest/json";
import { markGatewaySeen } from "../ingest/liveness";
import { deviceFor, gatewayFor } from "../ingest/provision";
import { judge, keep } from "../ingest/take-in";
import { messageUnusable } from "../lib/observability";
import type { Decoded } from "../telemetry/types";
import { handleC30Frame } from "./c30-frames";

/** The UID in a topic: after `d2g/`, at the end of every other one. */
function uidIn(topic: string): string | null {
  const parts = topic.split("/").filter(Boolean);
  if (parts.length < 2) return null;
  return parts[0] === "d2g" ? parts[1] : parts.at(-1)!;
}

/** Throws when something in it could not be dealt with. */
export async function handleUplink(topic: string, payload: Buffer, arrived = Date.now()): Promise<void> {
  if (topic.startsWith("g2d/")) return; // what the platform sends itself
  const uid = uidIn(topic);
  const gateway = uid === null ? null : await gatewayFor(uid, topic);
  if (!gateway) return;
  markGatewaySeen(gateway.id, arrived);

  // Answers about updates of the gateway, not measurements.
  if (topic.endsWith("/ota")) {
    const { handleOtaAck } = await import("../ota/manager");
    return handleOtaAck(gateway, payload);
  }

  const problem = gateway.transport === "transparent" ? (await handleC30Frame(gateway, payload, arrived)).problem : await handleJsonMessage(gateway, payload.toString("utf8"), arrived);
  if (!problem) return;
  messageUnusable(problem.reason);
  noteProblem(gateway, { at: arrived, bytes: payload.length, ...problem });
}

export async function handleJsonMessage(gateway: Gateway, text: string, arrived = Date.now()): Promise<Pick<Problem, "reason"> | undefined> {
  let message: unknown;
  try {
    message = JSON.parse(text);
  } catch {
    return { reason: "notJson" };
  }
  const readings = readingsIn(message);
  const newest = readings.reduce<number | null>((max, r) => (r.at !== null && r.at > (max ?? 0) ? r.at : max), null);
  const when = clockOf(gateway, newest, arrived);

  // First everything is kept, then it is looked at: one device that cannot be
  // dealt with, or a database that hangs, does not keep out the others.
  const now: Array<[Meter, Profile | undefined, Decoded["values"]]> = [];
  const failed: unknown[] = [];
  let used = 0;
  for (const r of readings) {
    try {
      const device = await deviceFor(gateway, r.address, r.model);
      if (!device) return undefined; // the gateway has been deleted
      const profile = (await fleet()).profiles.get(device.model);
      const decoded = decodeJson(r, profile);
      if (Object.keys(decoded.values).length + Object.keys(decoded.rejected).length === 0) continue;
      used++;
      const values = keep(device, profile, decoded, when(r.at), r.data);
      if (values) now.push([device, profile, values]);
    } catch (err) {
      failed.push(err);
    }
  }
  for (const [device, profile, values] of now) await judge(device, profile, values);
  if (failed.length > 0) throw failed[0];
  return used === 0 ? { reason: "empty" } : undefined;
}
