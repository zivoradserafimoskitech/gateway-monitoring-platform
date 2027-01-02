// Active control: write validated setpoints to devices.
//
// This is the one place every writer passes through — a person, the grid
// limit, peak shaving, plans, schedules, the watchdog refresh, OTA — so the
// rules are enforced here and nowhere else:
//
//  1. EMERGENCY STOP: a device that somebody has stopped is not written to,
//     except to bring it to zero.
//  2. WHITELIST: only keys declared in device_profiles.controllable for the
//     device's model.
//  3. VERIFICATION: a profile whose register map is still "draft" blocks all
//     writes until it has been checked against real hardware. The
//     allowUnverifiedControl override exists for commissioning; everything
//     written under it is logged with a WARNING. Reads are never blocked —
//     reading is how a map is verified.
//  4. RANGE: the value lies within the key's min/max and fits the register.
//  5. CONFIRMATION: "ok" means that the register was read back and holds the
//     value, or that the device acknowledged it and cannot be read back.
//  6. AUDIT: every attempt has a row in `commands`, written before it starts.
//
// Role checks are the callers' (tRPC: operator).
import { and, eq, inArray, lt } from "drizzle-orm";
import { getDb } from "../queries/connection";
import { commands, deviceProfiles, meters } from "@db/schema";
import type { InsertCommand, Meter } from "@db/schema";
import type { ModbusUnit } from "../lib/modbus-tcp";
import { isModbusException, isRequestTimeout } from "../poller/backoff";
import { emit } from "../webhooks/dispatch";
import { noteManualWrite } from "../ems/state";
import { guarded } from "../lib/error-reporting";
import { modelName } from "@contracts/profiles";
import { withDevice } from "./device-link";
import { encodeSetpoint, holdsSetpoint, type ControllableDef, type ControllableMap, type EncodedSetpoint } from "./encode";

export type { ControllableDef, ControllableMap } from "./encode";

/** The command was refused before anything was sent, and will be again until
 *  somebody changes the profile, the value or the lock. */
export class ControlError extends Error {}

export async function controllableForModel(model: string): Promise<ControllableMap> {
  const db = getDb();
  const rows = await db.select().from(deviceProfiles).where(eq(deviceProfiles.model, model)).limit(1);
  const c = rows[0]?.controllable as ControllableMap | null | undefined;
  return c ?? {};
}

/** Wave 5 / T1: verification fields of a model's profile (null = no profile). */
export interface ProfileVerification {
  verificationStatus: "draft" | "bench_verified" | "field_verified";
  allowUnverifiedControl: boolean;
}

export async function verificationForModel(model: string): Promise<ProfileVerification | null> {
  const db = getDb();
  const rows = await db
    .select({
      verificationStatus: deviceProfiles.verificationStatus,
      allowUnverifiedControl: deviceProfiles.allowUnverifiedControl,
    })
    .from(deviceProfiles)
    .where(eq(deviceProfiles.model, model))
    .limit(1);
  const r = rows[0];
  if (!r) return null;
  return { verificationStatus: r.verificationStatus, allowUnverifiedControl: r.allowUnverifiedControl === true };
}

/** Audit-log marker prepended to the command detail of every write executed
 *  under the allowUnverifiedControl commissioning override. */
export const UNVERIFIED_OVERRIDE_WARNING = "WARNING: commissioning override (allowUnverifiedControl) active — ";

/** How a command that really was sent has ended. */
export type LiveControlStatus = "ok" | "failed";

export interface ControlResult {
  // "preview" is a dry run: everything up to the bus write happened, nothing
  // was written. It is a distinct status rather than an "ok" with a prefix so
  // no caller can mistake a rehearsal for a command that reached the plant —
  // and because it is OUTSIDE LiveControlStatus, the compiler refuses to let
  // one be recorded in the commands table.
  status: LiveControlStatus | "preview";
  detail: string;
}

export interface ExecuteOptions {
  /**
   * §9.4: validate everything and report what WOULD happen, without touching
   * the bus. Deliberately the same function rather than a parallel "preview"
   * implementation — a rehearsal that ran different code from the performance
   * would be worth less than no rehearsal at all.
   */
  dryRun?: boolean;
  /** Part of an emergency stop. Goes through the lock, and only to zero. */
  stopping?: boolean;
  /** The device is brought to rest before the platform loses hold of it, and
   *  the lock on it is our own. */
  lettingGo?: boolean;
}

/** Reason of the lock on a device meanwhile (withDevicesAtRest in ./stop.ts). */
export const LETTING_GO = "being changed or deleted";

/**
 * §9.4 emergency stop. Read straight from the database rather than trusting
 * the Meter row the caller is holding: those rows come from caches with
 * multi-minute lifetimes, and a stop that takes effect in five minutes is not
 * a stop.
 */
async function controlLock(meterId: number): Promise<{ at: Date; reason: string | null } | null> {
  const rows = await getDb()
    .select({ at: meters.controlLockedAt, reason: meters.controlLockReason })
    .from(meters)
    .where(eq(meters.id, meterId))
    .limit(1);
  const row = rows[0];
  return row?.at ? { at: row.at, reason: row.reason ?? null } : null;
}

async function refuseIfLocked(meter: Meter, lettingGo: boolean | undefined): Promise<void> {
  const lock = await controlLock(meter.id);
  if (!lock || (lettingGo && lock.reason === LETTING_GO)) return;
  const since = lock.at.toISOString().slice(0, 16).replace("T", " ");
  throw new ControlError(
    `${meter.name} is under an emergency stop since ${since} UTC` +
      (lock.reason ? ` (${lock.reason})` : "") +
      ". Release it before commanding this device.",
  );
}

const READ_BACK_TRIES = 3;
/** Some devices show a new setpoint only after a moment. */
const READ_BACK_WAIT_MS = 400;

const text = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/**
 * Write a setpoint and see that the device has it. May run twice (see
 * withModbus), which is harmless: it always writes the same value.
 */
async function writeAndConfirm(unit: ModbusUnit, def: ControllableDef, want: EncodedSetpoint): Promise<ControlResult> {
  const at = `register ${def.address}`;
  let unanswered = false;
  try {
    await unit.write(want.fc, def.address, want.words);
  } catch (err) {
    if (isModbusException(err)) return { status: "failed", detail: `the device refused ${at} = ${want.raw}: ${text(err)}` };
    if (!isRequestTimeout(err)) throw err;
    // The answer may have been lost after the write was carried out. Reading
    // the register tells.
    unanswered = true;
  }
  for (let attempt = 1; ; attempt++) {
    let got: number[];
    try {
      const buf = await unit.read(3, def.address, want.words.length);
      got = want.words.map((_, i) => buf.readUInt16BE(i * 2));
    } catch (err) {
      if (unanswered) return { status: "failed", detail: `the device did not answer (${at} = ${want.raw})` };
      if (isModbusException(err)) return { status: "ok", detail: `${at} = ${want.raw} accepted by the device, which does not let it be read back` };
      if (isRequestTimeout(err)) return { status: "failed", detail: `${at} = ${want.raw} was accepted, but the device did not answer the check` };
      throw err;
    }
    if (holdsSetpoint(def, want, got)) return { status: "ok", detail: `${at} = ${want.raw}, verified by read-back` };
    if (attempt >= READ_BACK_TRIES) {
      return { status: "failed", detail: `read-back mismatch: wrote ${want.words.join(", ")} but ${at} reads ${got.join(", ")}` };
    }
    await new Promise((r) => setTimeout(r, READ_BACK_WAIT_MS));
  }
}

/** Write one setpoint. Throws ControlError when it must not be sent at all;
 *  everything that goes wrong afterwards is a result with status "failed". */
export async function executeControl(
  meter: Meter,
  key: string,
  value: number,
  opts: ExecuteOptions = {},
): Promise<ControlResult> {
  // The lock comes first and is absolute, whichever controller is asking. A
  // dry run is allowed through to report on it — describing a write is not one.
  const pastLock = opts.stopping === true && value === 0;
  if (!opts.dryRun && !pastLock) await refuseIfLocked(meter, opts.lettingGo);

  const allowed = await controllableForModel(meter.model);
  const def = allowed[key];
  if (!def) {
    throw new ControlError(
      `'${key}' is not controllable on model ${modelName(meter.model)}` +
        (Object.keys(allowed).length ? ` (allowed: ${Object.keys(allowed).join(", ")})` : " (model has no writable registers)"),
    );
  }
  // After the whitelist, before any bus traffic. An unreviewed address on a
  // write path can hit a protection threshold or calibration constant on a
  // live battery.
  const verification = await verificationForModel(meter.model);
  const draft = verification?.verificationStatus === "draft";
  if (draft && !verification.allowUnverifiedControl) {
    throw new ControlError(
      `Profile "${modelName(meter.model)}" is unverified. Control is blocked until the register ` +
        `map has been verified against real hardware (Settings → Device profiles → Verify).`,
    );
  }
  const withWarn = (r: ControlResult): ControlResult => (draft ? { ...r, detail: UNVERIFIED_OVERRIDE_WARNING + r.detail } : r);
  if (!Number.isFinite(value) || value < def.min || value > def.max) {
    throw new ControlError(`value ${value} out of range for '${key}' [${def.min}..${def.max}]`);
  }
  let want: EncodedSetpoint;
  try {
    want = encodeSetpoint(def, value);
  } catch (err) {
    throw new ControlError(`'${key}': ${text(err)}`);
  }
  const shown = `${value}${def.unit ? ` ${def.unit}` : ""}`;

  if (opts.dryRun) {
    // Everything above this line is the real path. Only the write is skipped.
    const stopped = await controlLock(meter.id);
    return withWarn({
      status: "preview",
      detail:
        `would write ${shown} to register ${def.address} (fc${want.fc}, ${want.type} = ${want.raw}) on ${meter.name}` +
        (stopped
          ? ` — BUT the device is under an emergency stop${stopped.reason ? ` (${stopped.reason})` : ""}, so a real command would be refused`
          : ""),
    });
  }

  const write = async (unit: ModbusUnit): Promise<ControlResult> => {
    // Asked again: the wait for the connection may have taken longer than
    // somebody needs to press the emergency stop.
    if (!pastLock) await refuseIfLocked(meter, opts.lettingGo);
    return writeAndConfirm(unit, def, want);
  };
  let result: ControlResult;
  try {
    result = await withDevice(meter, write, { attempts: 3 });
  } catch (err) {
    if (err instanceof ControlError) throw err;
    result = { status: "failed", detail: text(err) };
  }
  return withWarn({ ...result, detail: `${shown}: ${result.detail}` });
}

/** What every row about a device says. */
export const rowFor = (meter: Meter, kind: "control" | "stop" | "release", userId: number | null): InsertCommand => ({
  gatewayId: meter.gatewayId,
  meterId: meter.id,
  orgId: meter.orgId,
  kind,
  payloadHex: "-",
  topic: `control:${meter.model}`,
  status: "sent",
  createdAt: new Date(),
  userId,
});

/** How the record of a command begins that was not sent at all. */
export const REFUSED = "rejected: ";

export const put = async (command: InsertCommand): Promise<number> => (await getDb().insert(commands).values(command).$returningId())[0].id;

export interface LogOptions {
  /** Which strategy is writing (plan:<source>, peak:<id>, …). Without one it
   *  is a person, or something acting for one. */
  origin?: string;
  stopping?: boolean;
  lettingGo?: boolean;
  /** The device has this value already: it is written once more to be sure,
   *  and that is worth a line only when the device does not take it. */
  again?: boolean;
}

/**
 * executeControl with a row in `commands`. Deliberately has no dry-run
 * parameter: that table is the record of what was sent to plant, and a
 * rehearsal in it would be indistinguishable from the real thing in the one
 * place an incident review looks.
 *
 * The row is there before the device is written to, as "sent": a process that
 * dies in between leaves a trace of what it was doing.
 */
export async function executeAndLog(
  meter: Meter,
  key: string,
  value: number,
  userId: number | null,
  { origin, stopping, lettingGo, again = false }: LogOptions = {},
): Promise<ControlResult & { status: LiveControlStatus }> {
  const command: InsertCommand = {
    ...rowFor(meter, "control", userId),
    controlKey: key,
    controlValue: value,
    origin: origin ?? null,
    automatic: origin !== undefined && userId === null,
  };
  let commandId = again ? null : await put(command);
  const close = async (status: LiveControlStatus, detail: string): Promise<void> => {
    const outcome = { status, result: detail.slice(0, 500), respondedAt: new Date() };
    if (commandId !== null) await getDb().update(commands).set(outcome).where(eq(commands.id, commandId));
    else if (status === "ok") return;
    else commandId = await put({ ...command, ...outcome });
    // §9.15: the event an auditor asks for, emitted where the audit row is
    // written so the two cannot disagree. A refused write is the interesting
    // one for an integration: it is how an emergency stop or a failed
    // verification gate becomes visible outside this system.
    void emit(
      "command.executed",
      { commandId, meterId: meter.id, meterName: meter.name, gatewayId: meter.gatewayId, key, value, status, detail, userId, origin: origin ?? null },
      meter.orgId ?? null,
    );
  };
  try {
    const result = await executeControl(meter, key, value, { stopping, lettingGo });
    if (result.status === "preview") {
      // Unreachable: this function never asks for a dry run. The narrowing is
      // what lets the status be recorded, so the day someone adds a dryRun
      // parameter here they get a compile error.
      throw new Error("internal: preview result returned from a live control write");
    }
    await close(result.status, result.detail);
    // Whoever commands a device by hand takes it over from the EMS, which must
    // then not mistake its own last setpoint for the one in the device.
    if (origin === undefined) await noteManualWrite(meter.id, key, await controllableForModel(meter.model), result.status === "ok");
    return { ...result, status: result.status };
  } catch (err) {
    await close("failed", err instanceof ControlError ? `${REFUSED}${err.message}` : text(err));
    throw err;
  }
}

/** Longer than any command can take, waiting for a busy bus included. */
const LOST_AFTER_MS = 5 * 60_000;

/**
 * Commands whose process ended before it could note the outcome. "Sent" would
 * otherwise stand there for good, and nobody would go and look at the device.
 */
export async function closeLostCommands(now = Date.now()): Promise<number> {
  const [res] = await getDb()
    .update(commands)
    .set({
      status: "failed",
      result: "no result was recorded: the server stopped while the command was running. The device may have carried it out.",
      respondedAt: new Date(now),
    })
    .where(and(eq(commands.status, "sent"), inArray(commands.kind, ["control", "stop"]), lt(commands.createdAt, new Date(now - LOST_AFTER_MS))));
  return res.affectedRows;
}

let lostCommandTimer: NodeJS.Timeout | null = null;
export function startLostCommandLoop(): void {
  if (lostCommandTimer) return;
  const tick = guarded("lost-commands", () => closeLostCommands());
  lostCommandTimer = setInterval(() => void tick(), 30_000);
  lostCommandTimer.unref();
}
