// Message handlers: normalize G30 JSON uplinks and C30 transparent Modbus frames
// into telemetry rows, which then go past the alarm rules (alarms/rules.ts).
import { eq, and } from "drizzle-orm";
import { getDb } from "../queries/connection";
import { meters, deviceProfiles } from "@db/schema";
import { getTelemetryWriter } from "../telemetry";
import { markMeterSeen } from "./liveness";
import type { MetricKey, RegisterDef } from "@contracts/modbus";
import { DEFAULT_REGISTER_MAPS, DEFAULT_METER_PHASES } from "@contracts/modbus";
import { modelName, ownModel } from "@contracts/profiles";
import { parseResponse, decodeRegisters, inPlatformSign, registerSpan, buildBlocks, mapForUnit } from "../modbus";
import { ruleWatch } from "../alarms/rules";
import { telemetryValueRejected, telemetryValueDecoded, c30FrameUndecodable } from "../lib/observability";
import { pump, takeAnswer, takeBatch } from "./c30-bus";
import type { C30Request, Gateway, Meter } from "@db/schema";

// ─── Register maps (DB-backed, seeded from defaults) ────────────────────────
interface ProfileMeta {
  /** Whose it is; null = everybody's. */
  orgId: number | null;
  deviceType: string;
  brand: string | null;
  /** Its batteryPowerKw is positive while charging. */
  chargePositive: boolean;
}
let profileCache: {
  at: number;
  maps: Map<string, RegisterDef[]>;
  meta: Map<string, ProfileMeta>;
} | null = null;

export async function getRegisterMaps(): Promise<Map<string, RegisterDef[]>> {
  if (profileCache && Date.now() - profileCache.at < 30_000) return profileCache.maps;
  const db = getDb();
  let rows = await db.select().from(deviceProfiles);
  if (rows.length === 0) {
    // Seed defaults on first use
    for (const model of Object.keys(DEFAULT_REGISTER_MAPS) as Array<keyof typeof DEFAULT_REGISTER_MAPS>) {
      await db.insert(deviceProfiles).values({
        model,
        label: `${model} default map (verify vs vendor protocol doc)`,
        registerMap: DEFAULT_REGISTER_MAPS[model],
      });
    }
    rows = await db.select().from(deviceProfiles);
  }
  const maps = new Map<string, RegisterDef[]>();
  const meta = new Map<string, ProfileMeta>();
  for (const r of rows) {
    maps.set(r.model, inPlatformSign(r.registerMap as RegisterDef[], r.dischargePositive));
    meta.set(r.model, { orgId: r.orgId, deviceType: r.deviceType, brand: r.brand, chargePositive: r.dischargePositive === false });
  }
  profileCache = { at: Date.now(), maps, meta };
  return maps;
}

// v6/R10: profile metadata (deviceType/brand) for auto-provisioning.
export async function getProfileMeta(): Promise<Map<string, ProfileMeta>> {
  await getRegisterMaps();
  return profileCache!.meta;
}

export function invalidateProfileCache() {
  profileCache = null;
}

// ─── Auto-provisioning ───────────────────────────────────────────────────────
// Meters are cached in memory — at fleet scale every MQTT message would
// otherwise cost a metadata lookup, and the steady-state meter set is small
// enough (tens of thousands) to hold in RAM. Entries EXPIRE so that rows
// deleted or re-provisioned externally are eventually re-read (incident v2:
// a boot-time warmed cache kept serving meters whose gateway rows had been
// deleted afterwards → orphan meters/telemetry under dead gateway ids).
export const meterCache = new Map<string, { at: number; meter: Meter }>();
const METER_CACHE_TTL_MS = 600_000; // 10 min — ~0 extra DB load at ≥15 s publish rates

// Called by routers after meter/gateway deletes so the ingestion path can't
// resurrect removed rows from cache (#16). Full clear is fine — deletes are
// rare and the cache repopulates on the next message.
export function clearMeterCache(): void {
  meterCache.clear();
}

// v6/R10: one warning per unknown model, not one per message.
const unknownModelWarned = new Set<string>();

export async function ensureMeter(
  gateway: Gateway,
  slaveAddress: number,
  modelGuess?: string,
): Promise<Meter> {
  const cacheKey = `${gateway.id}:${slaveAddress}`;
  const cached = meterCache.get(cacheKey);
  if (cached && Date.now() - cached.at < METER_CACHE_TTL_MS) return cached.meter;

  const db = getDb();
  const existing = await db
    .select()
    .from(meters)
    .where(and(eq(meters.gatewayId, gateway.id), eq(meters.modbusAddress, slaveAddress)))
    .limit(1);
  if (existing[0]) {
    meterCache.set(cacheKey, { at: Date.now(), meter: existing[0] });
    return existing[0];
  }

  // v6/R10: any model that has a device profile is accepted (PV inverters,
  // BESS, weather stations included), with deviceType/brand taken from the
  // profile: the organisation's own one before that of the shared library.
  // Unknown guesses fall back to PEM3000 with a one-time warning.
  const meta = await getProfileMeta();
  const usable = (name: string): boolean => {
    const profile = meta.get(name);
    return profile !== undefined && (profile.orgId === null || profile.orgId === gateway.orgId);
  };
  const candidates = modelGuess ? [...(gateway.orgId === null ? [] : [ownModel(modelGuess, gateway.orgId)]), modelGuess] : [];
  const known = candidates.find(usable);
  if (modelGuess && !known && !unknownModelWarned.has(modelGuess)) {
    unknownModelWarned.add(modelGuess);
    console.warn(
      `[mqtt] auto-provision: unknown model "${modelGuess}" on gateway ${gateway.uid} addr ${slaveAddress} — falling back to PEM3000`,
    );
  }
  const model = known ?? "PEM3000";
  const { deviceType, brand } = (known && meta.get(known)) || { deviceType: "meter", brand: "VoltTrade" };
  try {
    const created = await db
      .insert(meters)
      .values({
        gatewayId: gateway.id,
        name: `${modelName(model)} #${slaveAddress}`,
        model,
        deviceType,
        brand,
        phases: (DEFAULT_METER_PHASES as Record<string, "single" | "three">)[modelName(model)] ?? "three",
        modbusAddress: slaveAddress,
        status: "online",
        lastSeenAt: new Date(),
        // §1.4: inherit the gateway's tenant. A meter on a gateway that HAS an
        // owner used to be created with org_id NULL anyway, so it was invisible
        // to the very tenant that owns the gateway it hangs off — the device
        // arrived on that tenant's own uplink, so there is nothing to guess.
        orgId: gateway.orgId ?? null,
        siteId: gateway.siteId ?? null,
      })
      .$returningId();
    const row = await db.select().from(meters).where(eq(meters.id, created[0].id)).limit(1);
    meterCache.set(cacheKey, { at: Date.now(), meter: row[0] });
    return row[0];
  } catch {
    // Concurrent first messages raced the insert — the row now exists, re-read it
    const raced = await db
      .select()
      .from(meters)
      .where(and(eq(meters.gatewayId, gateway.id), eq(meters.modbusAddress, slaveAddress)))
      .limit(1);
    if (raced[0]) {
      meterCache.set(cacheKey, { at: Date.now(), meter: raced[0] });
      return raced[0];
    }
    throw new Error("Failed to provision meter");
  }
}

// ─── Telemetry persistence + alarms ─────────────────────────────────────────
// Telemetry rows go through the batched writer (see api/telemetry) — at fleet
// scale this turns hundreds of single-row INSERTs per second into 1–2 bulk ones.
// Meter status updates are throttled to one UPDATE per meter per 30 s.

function touchMeter(meter: Meter, now: Date): void {
  // Liveness goes to the batched tracker — zero DB queries in the hot path.
  markMeterSeen(meter.id, now);
  meter.status = "online";
  meter.lastSeenAt = now;
}

export async function persistTelemetry(
  meter: Meter,
  values: Record<string, number>,
  raw: unknown,
  /** When the values were read, if that was not just now. */
  now = new Date(),
): Promise<void> {
  getTelemetryWriter().push({ meterId: meter.id, ts: now, values, raw });
  await touchMeter(meter, now);
  await ruleWatch.check(meter, values, (await getRegisterMaps()).get(meter.model));
}

// ─── G30 JSON uplink ─────────────────────────────────────────────────────────
const FIELD_ALIASES: Record<MetricKey, string[]> = {
  voltageL1: ["voltageL1", "U1", "u1", "V1", "v1", "Ua", "ua", "U", "voltage"],
  voltageL2: ["voltageL2", "U2", "u2", "V2", "v2", "Ub", "ub"],
  voltageL3: ["voltageL3", "U3", "u3", "V3", "v3", "Uc", "uc"],
  currentL1: ["currentL1", "I1", "i1", "Ia", "ia", "I", "current"],
  currentL2: ["currentL2", "I2", "i2", "Ib", "ib"],
  currentL3: ["currentL3", "I3", "i3", "Ic", "ic"],
  activePowerKw: ["activePowerKw", "P", "p", "Pt", "Psum", "activePower", "kW", "power"],
  reactivePowerKvar: ["reactivePowerKvar", "Q", "q", "Qt", "reactivePower", "kvar"],
  apparentPowerKva: ["apparentPowerKva", "S", "s", "St", "apparentPower", "kVA"],
  powerFactor: ["powerFactor", "PF", "pf", "PFt", "power_factor"],
  frequencyHz: ["frequencyHz", "F", "f", "Freq", "freq", "frequency", "Hz"],
  energyImportKwh: ["energyImportKwh", "Ep", "ep", "EpImp", "imp", "importEnergy", "kWh", "EPI"],
  energyExportKwh: ["energyExportKwh", "EpExp", "exp", "exportEnergy", "EPE"],
  demandKw: ["demandKw", "Dmd", "dmd", "demand"],
};

function pickNumber(obj: Record<string, unknown>, aliases: string[]): number | undefined {
  for (const key of aliases) {
    const v = obj[key];
    if (typeof v === "number" && Number.isFinite(v)) return v;
    if (typeof v === "string") {
      const n = Number(v);
      if (Number.isFinite(n)) return n;
    }
  }
  return undefined;
}

// #9: unit handling is now metadata-driven. If the device's register map
// declares the key's engineering unit, it decides: "kW"/"kvar"/"kVA" mean the
// value is already normalized, "W"/"var"/"VA" always convert. Only when the
// profile says nothing do we fall back to the magnitude heuristic.
const POWER_METRICS = new Set(["activePowerKw", "reactivePowerKvar", "apparentPowerKva", "demandKw"]);
const POWER_SOURCE_UNITS = new Set(["W", "var", "VA", "Wh"]);

// v6/R8: open-key unit handling. JSON uplinks carry engineering values; when
// the profile declares a W-class source unit for a key whose canonical name is
// kW-class (…Kw/…Kvar/…Kva) or Wh for …Kwh, convert — otherwise pass through.
function normalizeOpenKey(key: string, v: number, unit: string | undefined): number {
  if (!unit) return v;
  const needsDiv =
    (POWER_SOURCE_UNITS.has(unit) && /k(w|var|va)$/i.test(key)) ||
    (unit === "Wh" && /kwh$/i.test(key));
  return needsDiv ? Math.round((v / 1000) * 1000) / 1000 : v;
}

// Exported for unit tests (tests/normalize.test.ts).
export function normalizeValues(
  data: Record<string, unknown>,
  unitHints?: Map<string, string>,
  extraKeys?: Iterable<string>,
): Record<string, number> {
  const out: Record<string, number> = {};
  for (const metric of Object.keys(FIELD_ALIASES) as MetricKey[]) {
    const v = pickNumber(data, FIELD_ALIASES[metric]);
    if (v === undefined) continue;
    if (POWER_METRICS.has(metric)) {
      const unit = unitHints?.get(metric);
      if (unit !== undefined && !POWER_SOURCE_UNITS.has(unit)) {
        out[metric] = v; // profile says the value is already in kW-class units
        continue;
      }
      if (unit !== undefined || Math.abs(v) > 5000) {
        out[metric] = Math.round((v / 1000) * 1000) / 1000;
        continue;
      }
    }
    out[metric] = v;
  }
  // v6/R8: pass through any other numeric payload key that the device's
  // profile declares — this is what makes MQTT a real option for PV inverters
  // and BESS (dcPowerKw, socPercent, energyTotalKwh, …), whose keys are not
  // part of the 14 meter aliases and were silently dropped before.
  if (extraKeys) {
    for (const key of extraKeys) {
      if (key in out) continue;
      const v = pickNumber(data, [key]);
      if (v === undefined) continue;
      out[key] = normalizeOpenKey(key, v, unitHints?.get(key));
    }
  }
  return out;
}

interface G30Reading {
  addr: number;
  model?: string;
  data: Record<string, unknown>;
}

// Accepts several plausible G30 payload shapes:
//  { addr, model, data: {...} } | [ {...}, {...} ] | { "1": {...}, "2": {...} }
export function parseG30Payload(payload: unknown): G30Reading[] {
  const readings: G30Reading[] = [];
  const push = (addr: unknown, data: unknown, model?: unknown) => {
    const a = typeof addr === "number" ? addr : Number(addr);
    if (!Number.isInteger(a) || a < 0 || a > 247) return;
    if (data && typeof data === "object" && !Array.isArray(data)) {
      readings.push({ addr: a, data: data as Record<string, unknown>, model: typeof model === "string" ? model : undefined });
    }
  };

  if (Array.isArray(payload)) {
    for (const item of payload) {
      if (item && typeof item === "object") {
        const o = item as Record<string, unknown>;
        push(o.addr ?? o.address ?? o.slave ?? o.id, o.data ?? o.values ?? o, o.model ?? o.sn ?? o.type);
      }
    }
  } else if (payload && typeof payload === "object") {
    const o = payload as Record<string, unknown>;
    if (o.addr !== undefined || o.slave !== undefined || o.address !== undefined) {
      push(o.addr ?? o.slave ?? o.address, o.data ?? o.values ?? o, o.model ?? o.sn ?? o.type);
    } else {
      // Keyed by address: { "1": {...}, "2": {...} }
      for (const [k, v] of Object.entries(o)) {
        if (/^\d{1,3}$/.test(k)) push(Number(k), v);
      }
    }
  }
  return readings;
}

export async function handleG30Message(
  gateway: Gateway,
  payloadText: string,
): Promise<{ readings: number }> {
  let payload: unknown;
  try {
    payload = JSON.parse(payloadText);
  } catch {
    return { readings: 0 };
  }
  const readings = parseG30Payload(payload);
  const maps = await getRegisterMaps();
  const profiles = await getProfileMeta();
  let count = 0;
  for (const r of readings) {
    const meter = await ensureMeter(gateway, r.addr, r.model);
    // Unit hints from the meter's profile drive W→kW normalization (#9).
    const map = maps.get(meter.model);
    const hints = map ? new Map(map.map((d) => [d.key, d.unit ?? ""])) : undefined;
    // v6/R8: also accept the profile's open keys (PV/BESS/weather telemetry).
    const values = normalizeValues(r.data, hints, map?.map((d) => d.key));
    if (Object.keys(values).length === 0) continue;
    if (values.batteryPowerKw !== undefined && profiles.get(meter.model)?.chargePositive) values.batteryPowerKw = 0 - values.batteryPowerKw;
    await persistTelemetry(meter, values, r.data);
    count++;
  }
  return { readings: count };
}

// ─── C30 transparent Modbus uplink ───────────────────────────────────────────
// A Modbus RTU response carries NO start address. A frame is attributed
//  (a) to the request it answers (api/mqtt/c30-bus.ts), which names the
//      registers it asked for;
//  (b) when nobody asked, to the one block of the device's register map that
//      has its size;
//  (c) otherwise to nothing: it is dropped and counted
//      (c30_frames_undecodable_total). Missing data can be read again; data
//      decoded at the wrong address reaches billing.
export async function handleC30Frame(gateway: Gateway, frame: Buffer): Promise<{ decoded: boolean; exception?: number }> {
  const parsed = parseResponse(frame);
  if (!parsed) return { decoded: false };
  const request = await takeAnswer(gateway.id, parsed);
  if (request) {
    // The bus is free: what waits goes out while this answer is being stored.
    void pump(gateway.id).catch((err) => console.error("[c30] sending the next request failed:", err));
    if (request.kind === "read" || request.kind === "poll") {
      if (request.batch !== null) await storeC30Sample(request.batch);
      else await storeC30Answers([request]); // came late: its sample has been stored
    }
    return { decoded: parsed.exception === undefined, exception: parsed.exception };
  }
  if (parsed.exception !== undefined) return { decoded: false, exception: parsed.exception };
  if (parsed.data === undefined || (parsed.functionCode !== 3 && parsed.functionCode !== 4)) return { decoded: false };

  const meter = await ensureMeter(gateway, parsed.slave);
  const map = await c30Map(meter);
  const blocks = buildBlocks(map).filter((b) => b.functionCode === parsed.functionCode && b.words * 2 === parsed.data!.length);
  if (blocks.length !== 1) {
    c30FrameUndecodable(blocks.length > 1 ? "ambiguous" : registerSpan(map) === null ? "span_too_wide" : "no_match");
    return { decoded: false };
  }
  await noteSelfReport(meter);
  await persistC30(meter, map, [{ start: blocks[0].start, data: parsed.data }], new Date());
  return { decoded: true };
}

async function c30Map(meter: Meter): Promise<RegisterDef[]> {
  const map =
    (await getRegisterMaps()).get(meter.model) ??
    (DEFAULT_REGISTER_MAPS as Record<string, RegisterDef[]>)[modelName(meter.model)] ??
    DEFAULT_REGISTER_MAPS.PEM3000;
  return mapForUnit(map, meter);
}

async function persistC30(meter: Meter, map: RegisterDef[], parts: Array<{ start: number; data: Buffer }>, at: Date): Promise<void> {
  const values: Record<string, number> = {};
  for (const { start, data } of parts) {
    const decoded = decodeRegisters(map, data, start);
    Object.assign(values, decoded.values);
    for (const r of decoded.rejected) telemetryValueRejected(r.key);
  }
  for (const key of Object.keys(values)) telemetryValueDecoded(key);
  if (Object.keys(values).length === 0) return;
  await persistTelemetry(meter, values, { hex: parts.map((p) => p.data.toString("hex")) }, at);
}

async function storeC30Answers(rows: C30Request[]): Promise<void> {
  const done = rows.filter((r) => r.status === "done" && r.response);
  if (done.length === 0 || done[0].meterId === null) return;
  const [meter] = await getDb().select().from(meters).where(eq(meters.id, done[0].meterId)).limit(1);
  if (!meter) return; // deleted meanwhile
  const at = done[done.length - 1].doneAt ?? new Date();
  await persistC30(meter, await c30Map(meter), done.map((r) => ({ start: r.start, data: Buffer.from(r.response!, "hex") })), at);
}

/** Store what a batch of reads has brought, as one sample. */
export async function storeC30Sample(batch: string): Promise<void> {
  const rows = await takeBatch(batch);
  if (rows) await storeC30Answers(rows);
}

const selfReportNoted = new Map<number, number>();

/** Remember that the module sends by itself, so that it is not polled too. */
async function noteSelfReport(meter: Meter): Promise<void> {
  const now = Date.now();
  if (now - (selfReportNoted.get(meter.id) ?? 0) < 60_000) return;
  selfReportNoted.set(meter.id, now);
  await getDb().update(meters).set({ selfReportedAt: new Date(now) }).where(eq(meters.id, meter.id));
}
