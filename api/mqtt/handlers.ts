// Message handlers: normalize G30 JSON uplinks and C30 transparent Modbus frames
// into telemetry rows, and evaluate alarm rules.
import { eq, and, inArray } from "drizzle-orm";
import { getDb } from "../queries/connection";
import { isDuplicateKey } from "../queries/errors";
import { meters, alarmRules, alarms, alarmBreachState, deviceProfiles } from "@db/schema";
import { getTelemetryWriter, getTelemetryStore } from "../telemetry";
import { markMeterSeen } from "./liveness";
import type { MetricKey, RegisterDef } from "@contracts/modbus";
import { DEFAULT_REGISTER_MAPS, DEFAULT_METER_PHASES } from "@contracts/modbus";
import { modelName, ownModel } from "@contracts/profiles";
import { parseResponse, decodeRegisters, inPlatformSign, registerSpan, buildBlocks, mapForUnit } from "../modbus";
import { isInMaintenance, notifyAlarmBreach, notifyAlarmResolved } from "../alarms/notify";
import { alarmTransition } from "../alarms/hysteresis";
import { confirmStuck, stuckStep, type StuckRecord } from "../alarms/stuck";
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
  await evaluateAlarmRules(meter, values);
}

// ─── Alarm evaluation ────────────────────────────────────────────────────────
// Rules are cached for 30 s — evaluating per message must not hit the DB every time.
let rulesCache: { at: number; rules: (typeof alarmRules.$inferSelect)[] } | null = null;

export function invalidateRulesCache() {
  rulesCache = null;
}

async function getEnabledRules() {
  if (rulesCache && Date.now() - rulesCache.at < 30_000) return rulesCache.rules;
  const db = getDb();
  const rules = await db.select().from(alarmRules).where(eq(alarmRules.enabled, true));
  rulesCache = { at: Date.now(), rules };
  return rules;
}

// Breach state per (ruleId, meterId): an alarm fires on the transition INTO
// breach and resolves on the transition out. Re-alarming requires a new
// breach, so resolving in the UI while the condition persists does not spam
// fresh alarms.
//
// The authority is the alarm_breach_state table, because MQTT ingestion is
// deliberately NOT leased — the shared subscription balances it across
// replicas on purpose — so both replicas evaluate the same rules. With
// per-process state each kept its own view: a breach could be raised twice, or
// a clear missed entirely, and every restart forgot how long a condition had
// been going.
//
// The map stays as a read-through cache so the hot path (unchanged state,
// every sample) does not touch the database. Only TRANSITIONS are written.
interface BreachRecord {
  breached: boolean;
  /** When the condition started. Null when not breached. */
  since: number | null;
  /** When the rule actually fired, for duration rules. Null until it does. */
  raisedAt: number | null;
}
const breachState = new Map<string, BreachRecord>();

const breachKey = (ruleId: number, meterId: number) => `${ruleId}:${meterId}`;

/** Current record, consulting the database on first sight of a pair. */
async function loadBreachState(
  ruleId: number,
  meterId: number,
  breachedNow: boolean,
): Promise<BreachRecord> {
  const key = breachKey(ruleId, meterId);
  const cached = breachState.get(key);
  if (cached !== undefined) return cached;

  const db = getDb();
  try {
    const rows = await db
      .select()
      .from(alarmBreachState)
      .where(and(eq(alarmBreachState.ruleId, ruleId), eq(alarmBreachState.meterId, meterId)))
      .limit(1);
    const row = rows[0];
    if (row) {
      const rec: BreachRecord = {
        breached: row.breached === true || (row.breached as unknown) === 1,
        since: row.since ? row.since.getTime() : null,
        raisedAt: row.raisedAt ? row.raisedAt.getTime() : null,
      };
      breachState.set(key, rec);
      return rec;
    }
  } catch (err) {
    console.warn(
      "[alarms] breach state unavailable, falling back to alarm rows:",
      err instanceof Error ? err.message : err,
    );
  }

  // No stored state. Not in breach means nothing to reconstruct.
  if (!breachedNow) {
    const rec: BreachRecord = { breached: false, since: null, raisedAt: null };
    breachState.set(key, rec);
    return rec;
  }
  // In breach with no stored state: an open alarm row means the condition was
  // already known. #7: an ACKNOWLEDGED alarm is still an ongoing breach —
  // counting only "active" re-fired a fresh alarm for a condition the operator
  // had already acknowledged.
  const active = await db
    .select({ id: alarms.id, triggeredAt: alarms.triggeredAt })
    .from(alarms)
    .where(
      and(
        eq(alarms.ruleId, ruleId),
        eq(alarms.meterId, meterId),
        inArray(alarms.status, ["active", "acknowledged"]),
      ),
    )
    .limit(1);
  const rec: BreachRecord = active[0]
    ? {
        breached: true,
        since: active[0].triggeredAt ? new Date(active[0].triggeredAt).getTime() : Date.now(),
        raisedAt: active[0].triggeredAt ? new Date(active[0].triggeredAt).getTime() : Date.now(),
      }
    : { breached: false, since: null, raisedAt: null };
  breachState.set(key, rec);
  return rec;
}

/** Persist a transition. Cache first so the hot path never waits on the write. */
async function saveBreachState(ruleId: number, meterId: number, rec: BreachRecord): Promise<void> {
  breachState.set(breachKey(ruleId, meterId), rec);
  try {
    const db = getDb();
    const values = {
      ruleId,
      meterId,
      breached: rec.breached,
      since: rec.since === null ? null : new Date(rec.since),
      raisedAt: rec.raisedAt === null ? null : new Date(rec.raisedAt),
    };
    await db
      .insert(alarmBreachState)
      .values(values)
      .onDuplicateKeyUpdate({
        set: { breached: values.breached, since: values.since, raisedAt: values.raisedAt },
      });
  } catch (err) {
    console.warn(
      "[alarms] breach state write failed:",
      err instanceof Error ? err.message : err,
    );
  }
}

/** Test seam: drop the cache so the next evaluation re-reads the database. */
export function invalidateBreachCache(): void {
  breachState.clear();
}


// ─── §9.7 data quality: frozen registers ─────────────────────────────────────
// A stuck register is the failure every other rule is blind to: the device
// stays online and the value stays inside its thresholds, so nothing fires
// while that number feeds EMS decisions and billing reports.
//
// The run is tracked in memory so a healthy signal — which changes on almost
// every sample — costs one comparison and no I/O. Only once a run reaches the
// rule's window does it cost a query, and that query is what makes the answer
// survive a restart: the in-memory run dies with the process, the telemetry
// rows do not.
const stuckRuns = new Map<string, StuckRecord>();

/** Drop cached stuck runs (rule edits, tests). */
export function invalidateStuckRuns(): void {
  stuckRuns.clear();
}

async function isStuck(
  ruleId: number,
  meterId: number,
  metric: string,
  value: number,
  thresholdSec: number,
  now: number,
): Promise<boolean> {
  const key = `${ruleId}:${meterId}`;
  const windowMs = Math.max(0, thresholdSec) * 1000;
  const step = stuckStep(stuckRuns.get(key), value, now, windowMs);
  stuckRuns.set(key, step.next);
  if (step.kind !== "suspect") return false;

  try {
    const changedAt = await getTelemetryStore().lastChangeSince(
      meterId,
      metric,
      value,
      new Date(now - windowMs),
    );
    const { stuck, next } = confirmStuck(step.next, changedAt ? changedAt.getTime() : null, now, windowMs);
    stuckRuns.set(key, next);
    return stuck;
  } catch (err) {
    // A store that cannot answer must not invent an alarm about plant data.
    // Failing closed here means "no alarm", which is the same state as before
    // this rule existed — the opposite choice would page an operator because a
    // query timed out.
    console.warn(
      `[alarms] stuck check unavailable for meter ${meterId} ${metric}:`,
      err instanceof Error ? err.message : err,
    );
    return false;
  }
}

async function evaluateAlarmRules(
  meter: Meter,
  values: Record<string, number>,
): Promise<void> {
  const db = getDb();
  const rules = await getEnabledRules();
  for (const rule of rules) {
    if (rule.metric === "gatewayOffline") continue; // handled by the offline sweep
    if (rule.meterId && rule.meterId !== meter.id) continue;
    // Tenancy: a fleet-wide rule (meterId null) belongs to the org that
    // created it and must not evaluate against another tenant's meters. A
    // NULL-org rule is a global/system rule and applies everywhere.
    if (rule.orgId != null && rule.orgId !== (meter.orgId ?? null)) continue;
    const value = values[rule.metric];
    if (value === undefined || value === null) continue;

    const now = Date.now();
    const breached =
      rule.operator === "stuck"
        ? await isStuck(rule.id, meter.id, rule.metric, value, rule.threshold, now)
        : rule.operator === "gt"
          ? value > rule.threshold
          : value < rule.threshold;
    const durationMs = (rule.durationSec ?? 0) * 1000;
    const rec = await loadBreachState(rule.id, meter.id, breached);
    const decision = alarmTransition(rec, breached, now, durationMs);

    if (decision.action === "none") {
      // The clock may still have started or reset, which has to survive a
      // restart for a duration rule to ever accumulate.
      if (
        decision.next.breached !== rec.breached ||
        decision.next.since !== rec.since ||
        decision.next.raisedAt !== rec.raisedAt
      ) {
        await saveBreachState(rule.id, meter.id, decision.next);
      }
      continue;
    }

    if (decision.action === "raise") {
      // v7/C2: maintenance windows suppress NEW activations (evaluation keeps
      // running — resolves still flow through below).
      if (await isInMaintenance(meter)) continue;
      // #7 race-proofing: the unique generated column active_dedup_key
      // (rule:meter:gateway:metric while status active/acknowledged) makes the
      // check+insert atomic ACROSS processes/reloads. A duplicate-key error
      // means another evaluator won the race — the alarm already exists.
      try {
        const inserted = await db
          .insert(alarms)
          .values({
            ruleId: rule.id,
            meterId: meter.id,
            gatewayId: meter.gatewayId,
            metric: rule.metric,
            value,
            threshold: rule.threshold,
            severity: rule.severity,
            message:
              rule.operator === "stuck"
                ? `${rule.name}: ${rule.metric} has not changed from ${value} for ` +
                  `${Math.round(rule.threshold / 60)} min`
                : `${rule.name}: ${rule.metric} = ${value} ` +
                  `(${rule.operator === "gt" ? ">" : "<"} ${rule.threshold}` +
                  (durationMs > 0 ? ` for ${Math.round(durationMs / 60_000)} min` : "") +
                  ")",
            status: "active",
            triggeredAt: new Date(),
          })
          .$returningId();
        // v7/C2: fire-and-forget notification — never block ingestion on a
        // slow channel.
        if (inserted[0]?.id) void notifyAlarmBreach(inserted[0].id);
        await saveBreachState(rule.id, meter.id, decision.next);
      } catch (err) {
        if (isDuplicateKey(err)) {
          // Another replica won the race; it owns the alarm row, and our state
          // must agree or we would try to raise it again on the next sample.
          await saveBreachState(rule.id, meter.id, decision.next);
          continue;
        }
        throw err;
      }
    } else {
      await saveBreachState(rule.id, meter.id, decision.next);
      // Resolve acknowledged alarms too — the breach is over either way (#7).
      // Collect the ids first: the UPDATE nulls active_dedup_key, so after it
      // runs there is no way to find which rows were just closed, and whoever
      // was paged needs a return-to-normal notice.
      const closing = await db
        .select({ id: alarms.id })
        .from(alarms)
        .where(
          and(
            eq(alarms.ruleId, rule.id),
            eq(alarms.meterId, meter.id),
            inArray(alarms.status, ["active", "acknowledged"]),
          ),
        );
      await db
        .update(alarms)
        .set({ status: "resolved", resolvedAt: new Date() })
        .where(
          and(
            eq(alarms.ruleId, rule.id),
            eq(alarms.meterId, meter.id),
            inArray(alarms.status, ["active", "acknowledged"]),
          ),
        );
      for (const c of closing) void notifyAlarmResolved(c.id);
    }
  }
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
