import { z } from "zod";
import { and, count, eq, inArray } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import { authed, createRouter, engineer } from "../middleware";
import { getDb } from "../queries/connection";
import { parseJson } from "../queries/json";
import { isDuplicateKey } from "../queries/errors";
import { deviceProfiles, meters, orgs } from "@db/schema";
import type { DeviceProfile, Meter } from "@db/schema";
import { DEVICE_TYPES } from "@contracts/devices";
import { FormulaError, LONGEST_FORMULA } from "@contracts/formula";
import { changedReadings, checkReads, LEVELS, modelName, partFor, ProfileError, type Reads } from "@contracts/profiles";
import { fleetChanged } from "../ingest/fleet";
import { assertOrgRead, assertOrgWrite, orgWhere } from "../lib/org-scope";
import { CANONICAL_COLUMNS, importErrors, isNeeded, parseProfileCsv, profileToCsv, rowsToProfileMaps, type ColumnMapping } from "../profile-import/csv";
import { readDeviceRegisters } from "../profile-import/preview";
import { computeReadFlags, nameplateAbsMax, needsSignTest } from "../profile-import/verify";
import { findProfile, mayChange, nameTaken, placeOfNew, profileToChange, visibleProfiles } from "../profiles/access";
import { definitionOf, originOf, readsOf } from "../profiles/library";
import { ControlError, executeAndLog, UNVERIFIED_OVERRIDE_WARNING } from "../control/execute";
import { controllableProblem, encodeSetpoint, setpointType, type ControllableMap } from "../control/encode";
import { withDevicesAtRest } from "../control/stop";
import { abilities } from "../ems/abilities";
import { powerChannel, turnedAround, type RegisterWrite } from "../ems/power";
import { recentReadings } from "../telemetry/measured";

/** "@" separates an organisation's own profiles (contracts/profiles.ts). */
const NAME = z.string().trim().min(1).max(100).refine((name) => !name.includes("@"), 'A profile name cannot contain "@"');

const registerDefSchema = z.object({
  key: z.string().min(1).max(64),
  label: z.string().min(1).max(120),
  address: z.number().int().min(0).max(65535),
  functionCode: z.union([z.literal(3), z.literal(4)]),
  type: z.enum(["float32", "u32", "i32", "u16", "i16"]),
  scale: z.number(),
  unit: z.string().max(16),
  wordSwap: z.boolean().optional(),
  // v3 codec extensions — MUST round-trip through the UI editor or ESMU-style
  // biased/strided maps silently break on save (v4 review finding #6).
  offset: z.number().optional(),
  // Plausibility bounds: a value outside them is dropped, not stored.
  min: z.number().optional(),
  max: z.number().optional(),
  addressStride: z
    .object({
      firstUnit: z.number().int().min(1),
      stride: z.number().int().min(1),
    })
    .optional(),
  helper: z.boolean().optional(),
  noAddress: z.boolean().optional(),
});

const derivedDefSchema = z.object({
  key: z.string().min(1).max(64),
  label: z.string().min(1).max(120),
  unit: z.string().max(16),
  formula: z.string().min(1).max(LONGEST_FORMULA),
  min: z.number().optional(),
  max: z.number().optional(),
});

const statesSchema = z.record(
  z.string().min(1).max(64),
  z.object({
    bits: z.boolean().optional(),
    texts: z.array(z.object({ code: z.number().int(), text: z.string().min(1).max(200), level: z.enum(LEVELS).optional() })).max(1000),
    others: z.enum(LEVELS).optional(),
  }),
);

export const profilesRouter = createRouter({
  list: authed.query(async ({ ctx }) => {
    const db = getDb();
    const rows = await db
      .select({ profile: deviceProfiles, orgName: orgs.name })
      .from(deviceProfiles)
      .leftJoin(orgs, eq(orgs.id, deviceProfiles.orgId))
      .where(visibleProfiles(ctx.user))
      .orderBy(deviceProfiles.model);
    const used = await db.select({ model: meters.model, devices: count() }).from(meters).where(orgWhere(ctx.user, meters.orgId)).groupBy(meters.model);
    const devicesOf = new Map(used.map((u) => [u.model, u.devices]));
    return rows.map(({ profile: p, orgName }) => ({
      ...p,
      ...readsOf(p),
      controllable: parseJson<ControllableMap>(p.controllable),
      name: modelName(p.model),
      /** Not of the shared library. */
      own: p.orgId !== null,
      orgName,
      mayChange: mayChange(ctx.user, p),
      /** How many of the devices this person sees have it. */
      devices: devicesOf.get(p.model) ?? 0,
      power: abilities({ controllable: p.controllable, verification: p.verificationStatus, override: p.allowUnverifiedControl }).power,
      needsSignTest: needsSignTest(p.deviceType, parseJson<ControllableMap>(p.controllable)),
      library: fromLibrary(p),
    }));
  }),

  // How its devices are read: the registers, what is worked out from them, and
  // what the numbers of states mean.
  updateMap: engineer
    .input(
      z.object({
        id: z.number(),
        registerMap: z.array(registerDefSchema).min(1).max(1000),
        derived: z.array(derivedDefSchema).max(200).optional(),
        states: statesSchema.optional(),
        label: z.string().min(1).max(255).optional(),
        force: z.boolean().optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const profile = await profileToChange(ctx.user, input.id);
      const is = readsOf(profile);
      const reads = { registerMap: input.registerMap, derived: input.derived ?? is.derived, states: input.states ?? is.states };
      assertReads(reads);
      const { entails, changed } = readDifferently(profile, reads);
      ctx.audit.note = `${modelName(profile.model)}${changed.length > 0 ? `: ${changed.join(", ")} read differently` : ""}`;
      return changeProfile(
        profile,
        {
          registerMap: input.registerMap,
          // NULL: nobody has said anything about it, so the library still may.
          ...(input.derived ? { derived: input.derived } : {}),
          ...(input.states ? { states: input.states } : {}),
          ...(input.label ? { label: input.label } : {}),
          ...entails,
        },
        { userId: ctx.user?.id ?? null, force: input.force },
      );
    }),

  // The library says something else about these devices than this profile: it
  // has been corrected since, or somebody has changed the profile.
  takeFromLibrary: engineer.input(z.object({ id: z.number(), force: z.boolean().optional() })).mutation(async ({ input, ctx }) => {
    const profile = await profileToChange(ctx.user, input.id);
    const origin = originOf(profile);
    if (!origin) throw new TRPCError({ code: "BAD_REQUEST", message: "The library has nothing else for this profile" });
    const definition = definitionOf(origin.profile);
    const { entails, changed } = readDifferently(profile, readsOf(definition as DeviceProfile));
    ctx.audit.note = `${modelName(profile.model)}: as in the library${changed.length > 0 ? `, ${changed.join(", ")} read differently` : ""}`;
    return changeProfile(profile, { ...definition, ...entails }, { userId: ctx.user?.id ?? null, force: input.force });
  }),

  // A copy is the same in everything, whether it is verified included: devices
  // that change over to it go on as before. An organisation gets its own one;
  // for the whole platform it goes into the shared library.
  copy: engineer
    .input(z.object({ id: z.number(), name: NAME, deviceIds: z.array(z.number()).max(1000).default([]) }))
    .mutation(async ({ input, ctx }) => {
      const source = await findProfile(ctx.user, input.id);
      const ids = [...new Set(input.deviceIds)];
      const devices = ids.length > 0 ? await getDb().select().from(meters).where(inArray(meters.id, ids)) : [];
      for (const id of ids) {
        const device = devices.find((d) => d.id === id);
        assertOrgWrite(ctx.user, device?.orgId, "Device");
        if (device!.model !== source.model) {
          throw new TRPCError({ code: "BAD_REQUEST", message: `${device!.name} does not have the profile that is being copied` });
        }
      }
      ctx.audit.note = `${modelName(source.model)} → ${input.name}, ${ids.length} device(s) changed over`;
      const { id: _, createdAt: _c, updatedAt: _u, faultCodes: _f, ...columns } = source;
      const same = {
        ...columns,
        registerMap: parseJson(source.registerMap),
        derived: parseJson(source.derived),
        states: parseJson(source.states),
        controllable: parseJson(source.controllable),
        watchdog: parseJson(source.watchdog),
      };
      const place = placeOfNew(ctx.user, input.name);
      try {
        const id = await getDb().transaction(async (tx) => {
          const [created] = await tx.insert(deviceProfiles).values({ ...same, ...place }).$returningId();
          if (ids.length > 0) {
            await tx.update(meters).set({ model: place.model }).where(and(inArray(meters.id, ids), eq(meters.model, source.model)));
          }
          return created.id;
        });
        fleetChanged();
        return { id, model: place.model, name: input.name };
      } catch (err) {
        if (isDuplicateKey(err)) throw nameTaken(input.name);
        throw err;
      }
    }),

  // Refused while any device uses it: those would be left without a register
  // map, and without the list of registers that may be written.
  remove: engineer.input(z.object({ id: z.number() })).mutation(async ({ input, ctx }) => {
    const profile = await profileToChange(ctx.user, input.id);
    const db = getDb();
    const inUse = await db.select({ id: meters.id }).from(meters).where(eq(meters.model, profile.model)).limit(1);
    if (inUse[0]) {
      throw new TRPCError({ code: "CONFLICT", message: `Devices still use the profile "${modelName(profile.model)}"` });
    }
    ctx.audit.note = modelName(profile.model);
    await db.delete(deviceProfiles).where(eq(deviceProfiles.id, profile.id));
    fleetChanged();
    return { ok: true };
  }),

  // Verification state, and the override that allows commands with a draft
  // while a device is being commissioned. Status transitions offered here:
  //   → field_verified: after it has run at a site (records who and when);
  //   → draft: revert (clears both).
  // bench_verified is deliberately NOT settable here — it is earned through
  // the guided bench-verification workflow, never by a shortcut.
  updateVerification: engineer
    .input(
      z.object({
        id: z.number(),
        allowUnverifiedControl: z.boolean().optional(),
        verificationStatus: z.enum(["draft", "field_verified"]).optional(),
        verifiedNotes: z.string().max(4000).nullable().optional(),
        sourceDocument: z.string().max(500).nullable().optional(),
        force: z.boolean().optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const profile = await profileToChange(ctx.user, input.id);
      const patch: ProfilePatch = {};
      if (input.allowUnverifiedControl !== undefined) patch.allowUnverifiedControl = input.allowUnverifiedControl;
      if (input.verificationStatus !== undefined) {
        const verified = input.verificationStatus === "field_verified";
        if (verified) assertSignKnown(profile);
        patch.verificationStatus = input.verificationStatus;
        patch.verifiedBy = verified ? (ctx.user?.id ?? null) : null;
        patch.verifiedAt = verified ? new Date() : null;
      }
      if (input.verifiedNotes !== undefined) patch.verifiedNotes = input.verifiedNotes;
      if (input.sourceDocument !== undefined) patch.sourceDocument = input.sourceDocument;
      return changeProfile(profile, patch, { userId: ctx.user?.id ?? null, force: input.force });
    }),

  // ─── Wave 5 / T2: CSV import/export — adding a vendor is data entry ──────
  //
  // previewImport: parse + validate the CSV and (optionally) read a live
  // device's CURRENT values for each row through the poller's decode path, so
  // a wrong scale or byte order is visible BEFORE anything is saved.
  previewImport: engineer
    .input(
      z.object({
        csv: z.string().min(1).max(2_000_000),
        // canonical column → spreadsheet header; missing entries auto-detect
        mapping: z.record(z.string(), z.string()).optional(),
        deviceId: z.number().int().positive().optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const parsed = parseProfileCsv(input.csv, sanitizeMapping(input.mapping));
      const wrong = importErrors(parsed);
      let live: Awaited<ReturnType<typeof readDeviceRegisters>> | undefined;
      if (input.deviceId !== undefined) {
        const [meter] = await getDb().select().from(meters).where(eq(meters.id, input.deviceId)).limit(1);
        assertOrgRead(ctx.user, meter?.orgId, "Device");
        const { registerMap, derived } = rowsToProfileMaps(parsed.rows, parsed.derived).reads;
        live = await readDeviceRegisters(meter, registerMap, derived);
      }
      const rows = [...parsed.rows, ...parsed.derived.map((d) => ({ ...d, description: d.label, writable: false }))];
      const shown = new Set(rows.map((r) => r.row));
      return {
        columns: CANONICAL_COLUMNS.map((name) => ({ name, needed: isNeeded(name) })),
        headers: parsed.headers,
        mapping: parsed.mapping,
        rows: rows
          .sort((a, b) => a.row - b.row)
          .map((r) => ({ ...r, errors: wrong.filter((e) => e.row === r.row).map((e) => e.message), live: live?.values[r.key] })),
        /** Of the whole file, and of lines that could not be read at all. */
        errors: wrong.filter((e) => !shown.has(e.row)),
        liveError: live?.error,
      };
    }),

  // importCsv: validate, then insert as a DRAFT profile with source="vendor".
  // sourceDocument is REQUIRED (constraint #5) — when a map turns out wrong
  // six months later, the first question is which document it came from.
  importCsv: engineer
    .input(
      z.object({
        csv: z.string().min(1).max(2_000_000),
        mapping: z.record(z.string(), z.string()).optional(),
        model: NAME,
        label: z.string().min(1).max(255),
        sourceDocument: z.string().max(500),
        brand: z.string().max(64).optional(),
        deviceType: z.enum(DEVICE_TYPES).optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const sourceDocument = input.sourceDocument.trim();
      if (!sourceDocument) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Name the vendor's document this register map comes from, with its revision" });
      }
      const parsed = parseProfileCsv(input.csv, sanitizeMapping(input.mapping));
      const [first, ...more] = importErrors(parsed);
      if (first) {
        // The whole of it: a register map that is partly wrong is worse than
        // none. The page has shown all of them before.
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: `Nothing was imported, ${more.length + 1} mistake(s). Line ${first.row}: ${first.message}`,
        });
      }
      const db = getDb();
      const place = placeOfNew(ctx.user, input.model);
      const existing = await db.select().from(deviceProfiles).where(eq(deviceProfiles.model, place.model)).limit(1);
      if (existing[0]) throw nameTaken(input.model);
      const { reads, controllable } = rowsToProfileMaps(parsed.rows, parsed.derived);
      const inserted = await db
        .insert(deviceProfiles)
        .values({
          ...place,
          label: input.label,
          brand: input.brand ?? null,
          deviceType: input.deviceType ?? "bess",
          protocol: "rtu",
          source: "vendor",
          sourceDocument,
          ...reads,
          controllable: Object.keys(controllable).length > 0 ? controllable : null,
          // Always draft — control stays blocked until the bench-verification
          // workflow (Task 3) promotes the profile.
          verificationStatus: "draft",
        })
        .$returningId();
      fleetChanged();
      return { id: inserted[0].id, model: place.model, name: input.model };
    }),

  // exportCsv: flatten a profile back to the canonical CSV (sharing a verified
  // map between installations, diffing after a vendor firmware revision).
  // Viewers may export — this is a read.
  exportCsv: authed.input(z.object({ id: z.number() })).mutation(async ({ input, ctx }) => {
    const profile = await findProfile(ctx.user, input.id);
    return {
      filename: `${modelName(profile.model)}.csv`,
      csv: profileToCsv(readsOf(profile), parseJson<ControllableMap>(profile.controllable)),
    };
  }),

  // ─── Wave 5 / T3: bench verification workflow ────────────────────────────
  // The guided path that turns a draft profile into bench_verified. Steps 2–3
  // deliberately go through the EXISTING control path — on a draft profile that
  // means the T1 gate, so allowUnverifiedControl must be enabled first, and
  // completion clears it again. A profile of the shared library is recorded as
  // verified by a platform administrator only; an organisation tries it out,
  // and verifies a copy of its own.

  // Step 1 — read verification: poll EVERY key in the register map via the
  // T2 live-read path, work out what follows from them, and flag declared min/max violations plus scaling-error
  // heuristics (SoC > 100 %, voltage > 1000 V, power beyond the nameplate).
  verifyRead: engineer
    .input(z.object({ profileId: z.number(), deviceId: z.number() }))
    .mutation(async ({ input, ctx }) => {
      const profile = await findProfile(ctx.user, input.profileId);
      const meter = await loadMeterForVerify(ctx.user, input.deviceId);
      assertModelMatch(profile, meter);
      const { registerMap, derived } = readsOf(profile);
      const controllable = parseJson<ControllableMap>(profile.controllable);
      const nameplate = nameplateAbsMax(controllable);
      const res = await readDeviceRegisters(meter, registerMap, derived);
      const rows = [...registerMap, ...derived].map((def) => {
        const live = res.values[def.key];
        const flags = computeReadFlags(
          { key: def.key, unit: def.unit, min: def.min, max: def.max, value: live?.value },
          nameplate,
        );
        return {
          key: def.key,
          label: def.label,
          unit: def.unit,
          min: def.min,
          max: def.max,
          raw: live?.raw,
          value: live?.value,
          error: live?.error,
          inRange:
            live?.value === undefined || (def.min === undefined && def.max === undefined)
              ? null
              : !flags.includes("out_of_range"),
          flags,
        };
      });
      return { ok: res.ok, error: res.error, nameplateAbsMax: nameplate ?? null, rows };
    }),

  // Step 2 — which way round the device counts. First a small discharge is
  // commanded, through the same control path as everything else: on a draft
  // profile that requires allowUnverifiedControl.
  signTestPower: engineer
    .input(z.object({ profileId: z.number(), deviceId: z.number(), run: z.boolean() }))
    .mutation(async ({ input, ctx }) => {
      const profile = await findProfile(ctx.user, input.profileId);
      const meter = await loadMeterForVerify(ctx.user, input.deviceId);
      assertModelMatch(profile, meter);
      const channel = powerChannel(parseJson<ControllableMap>(profile.controllable) ?? {});
      if (!channel || channel.maxKw <= 0) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "The profile has no register that sets this device's discharge power." });
      }
      const kw = input.run ? Math.round(channel.maxKw * SIGN_TEST_SHARE * 100) / 100 : 0;
      const result = await writeAll(meter, channel.writes(kw), ctx.user?.id ?? null);
      return { kw, ...result };
    }),

  // Then the operator says what the battery does. What its register shows at
  // that moment is read here: a person who had to report both used to turn the
  // sign back when the test was repeated on a profile that was right already.
  verifySign: engineer
    .input(
      z.object({
        profileId: z.number(),
        deviceId: z.number(),
        discharging: z.boolean(),
        /** The battery is doing this because signTestPower told it to discharge. */
        commanded: z.boolean().default(false),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const db = getDb();
      const profile = await profileToChange(ctx.user, input.profileId);
      const meter = await loadMeterForVerify(ctx.user, input.deviceId);
      assertModelMatch(profile, meter);
      const controllable = parseJson<ControllableMap>(profile.controllable) ?? {};
      const channel = powerChannel(controllable);
      const reads = await batteryPowerByDevice(profile, meter);
      if (reads === null && !input.commanded) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "The profile does not read the power of this battery: there is no direction to find out" });
      }
      if (reads !== null && Math.abs(reads) < Math.max(0.05, 0.005 * (channel?.maxKw ?? 0))) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: `batteryPowerKw reads ${reads} kW, which is too little to tell a direction. Wait until the battery has started, or run it at a higher power, and answer again.`,
        });
      }
      const stopped = input.commanded && channel ? (await writeAll(meter, channel.writes(0), ctx.user?.id ?? null)).ok : true;

      // Told to discharge, and it charges: the setpoint counts the other way.
      if (input.commanded && !input.discharging) {
        const turned = turnedAround(controllable)!;
        const problem = Object.values(turned).flatMap((def) => controllableProblem(def) ?? []).at(0);
        if (problem) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: `The battery charges when it is told to discharge, and the setpoint cannot simply be turned round (${problem}). Correct the register map.`,
          });
        }
        await db.update(deviceProfiles).set({ controllable: turned, dischargePositive: null }).where(eq(deviceProfiles.id, profile.id));
        fleetChanged();
        return { setpointTurned: true as const, reads, dischargePositive: null, stopped };
      }

      const dischargePositive = reads === null || (reads > 0) === input.discharging;
      await db.update(deviceProfiles).set({ dischargePositive }).where(eq(deviceProfiles.id, profile.id));
      fleetChanged();
      return { setpointTurned: false as const, reads, dischargePositive, stopped };
    }),

  // Step 3 — control round-trip: write a small safe value for ONE writable
  // key via the existing control path (ALL gates apply — whitelist, range,
  // and the T1 draft gate; a draft profile without the override surfaces the
  // ControlError BY DESIGN), then read the register back and show the raw
  // register value alongside the scaled engineering value.
  verifyControlRoundTrip: engineer
    .input(
      z.object({
        profileId: z.number(),
        deviceId: z.number(),
        key: z.string().min(1).max(64),
        value: z.number().finite(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const profile = await findProfile(ctx.user, input.profileId);
      const meter = await loadMeterForVerify(ctx.user, input.deviceId);
      assertModelMatch(profile, meter);
      const controllable = parseJson<ControllableMap>(profile.controllable) ?? {};
      const def = controllable[input.key];
      if (!def) {
        throw new TRPCError({ code: "BAD_REQUEST", message: `'${input.key}' is not a writable key on profile ${modelName(profile.model)}` });
      }
      let result;
      try {
        result = await executeAndLog(meter, input.key, input.value, ctx.user?.id ?? null);
      } catch (err) {
        // Draft gate / range / whitelist failures are the DESIGNED behaviour —
        // surface them to the wizard so the operator sees the gate working.
        if (err instanceof ControlError) throw new TRPCError({ code: "BAD_REQUEST", message: err.message });
        throw err;
      }
      // Structured read-back: raw register + scaled value side by side, so a
      // wrong scale is visible (controllable scale is the INVERSE convention:
      // register value = setpoint × scale → engineering value = raw ÷ scale).
      const rb = await readDeviceRegisters(meter, [
        {
          key: input.key,
          label: input.key,
          address: def.address,
          functionCode: 3,
          type: setpointType(def),
          wordSwap: def.wordSwap,
          scale: 1 / (def.scale ?? 1),
          unit: def.unit ?? "",
        },
      ]);
      const live = rb.values[input.key];
      const readBack: { raw?: number; value?: number; error?: string } =
        live && !live.error ? { raw: live.raw, value: live.value } : { error: live?.error ?? rb.error ?? "read-back failed" };
      return {
        status: result.status,
        detail: result.detail,
        warning: result.detail.startsWith(UNVERIFIED_OVERRIDE_WARNING),
        key: input.key,
        written: input.value,
        expectedRaw: encodeSetpoint(def, input.value).raw,
        readBack,
      };
    }),

  // Completion: promote draft → bench_verified, record who/when/what (firmware
  // + serial + tested notes), and CLEAR the commissioning override.
  completeBenchVerification: engineer
    .input(
      z.object({
        profileId: z.number(),
        firmwareVersion: z.string().max(120),
        serial: z.string().max(120),
        testedNotes: z.string().max(4000),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const db = getDb();
      const profile = await profileToChange(ctx.user, input.profileId);
      assertSignKnown(profile);
      const verifiedNotes =
        `Firmware: ${input.firmwareVersion.trim() || "—"}\n` +
        `Serial: ${input.serial.trim() || "—"}\n` +
        `Tested: ${input.testedNotes.trim() || "—"}`;
      await db
        .update(deviceProfiles)
        .set({
          verificationStatus: "bench_verified",
          verifiedBy: ctx.user?.id ?? null,
          verifiedAt: new Date(),
          verifiedNotes,
          // The commissioning escape hatch exists for the bench — leaving it
          // on after verification would silently keep every write WARNINGed.
          allowUnverifiedControl: false,
        })
        .where(eq(deviceProfiles.id, profile.id));
      fleetChanged();
      const rows = await db.select().from(deviceProfiles).where(eq(deviceProfiles.id, profile.id)).limit(1);
      return rows[0];
    }),
});

/** Keep only canonical mapping keys; values are header names in the CSV. */
function sanitizeMapping(mapping: Record<string, string> | undefined): ColumnMapping {
  if (!mapping) return {};
  const out: Record<string, string> = {};
  for (const col of CANONICAL_COLUMNS) {
    const v = mapping[col];
    if (typeof v === "string" && v.trim() !== "") out[col] = v;
  }
  return out as ColumnMapping;
}

/** What the library has for this profile that is not as it is here. */
function fromLibrary(p: DeviceProfile): { label: string; outdated: boolean } | null {
  const origin = originOf(p);
  return origin && { label: origin.profile.label, outdated: origin.outdated };
}

function assertReads(reads: Reads): void {
  try {
    checkReads(reads);
  } catch (err) {
    if (err instanceof ProfileError || err instanceof FormulaError) throw new TRPCError({ code: "BAD_REQUEST", message: err.message });
    throw err;
  }
}

/**
 * Control decides by some of the readings. When they are read in another way
 * from now on, what was verified is no longer what is in use: the profile is a
 * draft again, and which way round the battery counts has to be found out anew.
 */
function readDifferently(profile: DeviceProfile, reads: Reads): { changed: string[]; entails: ProfilePatch } {
  const changed = changedReadings(readsOf(profile), reads);
  const controls = Object.keys(parseJson<ControllableMap>(profile.controllable) ?? {}).length > 0;
  const again = profile.verificationStatus !== "draft" && controls && changed.length > 0;
  return {
    changed,
    entails: {
      ...(changed.includes("batteryPowerKw") ? { dischargePositive: null } : {}),
      ...(again ? { verificationStatus: "draft", verifiedBy: null, verifiedAt: null, allowUnverifiedControl: false } : {}),
    },
  };
}

// ─── Wave 5 / T3 helpers ────────────────────────────────────────────────────

type ProfilePatch = Partial<typeof deviceProfiles.$inferInsert>;

/** May its devices be commanded? */
const mayCommand = (p: Pick<DeviceProfile, "verificationStatus" | "allowUnverifiedControl">): boolean =>
  p.verificationStatus !== "draft" || p.allowUnverifiedControl === true;

/** Its devices are brought to rest first when the change puts an end to
 *  commands: not even an emergency stop would reach them afterwards. */
async function changeProfile(profile: DeviceProfile, patch: ProfilePatch, who: { userId: number | null; force?: boolean }): Promise<DeviceProfile> {
  const db = getDb();
  const change = async () => {
    if (Object.keys(patch).length > 0) await db.update(deviceProfiles).set(patch).where(eq(deviceProfiles.id, profile.id));
    fleetChanged();
    return (await db.select().from(deviceProfiles).where(eq(deviceProfiles.id, profile.id)).limit(1))[0];
  };
  if (!mayCommand(profile) || mayCommand({ ...profile, ...patch })) return change();
  return withDevicesAtRest(await db.select().from(meters).where(eq(meters.model, profile.model)), who, change);
}

/** The EMS relies on it for every battery whose power can be set. */
function assertSignKnown(profile: DeviceProfile): void {
  if (!needsSignTest(profile.deviceType, parseJson<ControllableMap>(profile.controllable)) || profile.dischargePositive !== null) return;
  throw new TRPCError({
    code: "BAD_REQUEST",
    message:
      "Sign convention not recorded — the power of this battery can be set, so bench verification " +
      "requires step 2 (does it discharge when told to, and what does batteryPowerKw read then?).",
  });
}

async function loadMeterForVerify(user: Parameters<typeof assertOrgWrite>[0], deviceId: number): Promise<Meter> {
  const [meter] = await getDb().select().from(meters).where(eq(meters.id, deviceId)).limit(1);
  assertOrgWrite(user, meter?.orgId, "Device");
  return meter;
}

/** Part of the rated power that is commanded to see which way the battery goes. */
const SIGN_TEST_SHARE = 0.05;

/** A power setpoint, all of its registers. */
async function writeAll(meter: Meter, writes: RegisterWrite[], userId: number | null): Promise<{ ok: boolean; detail: string }> {
  const details: string[] = [];
  let ok = true;
  for (const w of writes) {
    try {
      const result = await executeAndLog(meter, w.key, w.value, userId);
      ok &&= result.status === "ok";
      details.push(result.detail);
    } catch (err) {
      if (err instanceof ControlError) throw new TRPCError({ code: "BAD_REQUEST", message: err.message });
      throw err;
    }
  }
  return { ok, detail: details.join("; ") };
}

/** The battery's power as the device itself signs it, or as the formula of its
 *  profile has it; null when there is neither, and nothing to be turned round. */
async function batteryPowerByDevice(profile: DeviceProfile, meter: Meter): Promise<number | null> {
  const { registerMap, derived } = partFor("batteryPowerKw", readsOf(profile));
  if (registerMap.length === 0) return null;
  const live = await readDeviceRegisters(meter, registerMap, derived);
  const value = live.values.batteryPowerKw?.value;
  if (value !== undefined) return value;
  // Behind a G30 nothing can be asked; its last report is in the platform's sign.
  const last = (await recentReadings([meter.id])).get(meter.id)?.batteryPowerKw?.value;
  if (last !== undefined) return profile.dischargePositive === false ? 0 - last : last;
  throw new TRPCError({
    code: "BAD_REQUEST",
    message: `batteryPowerKw could not be read: ${live.values.batteryPowerKw?.error ?? live.error ?? "no recent value"}`,
  });
}

function assertModelMatch(profile: { model: string }, meter: { model: string }): void {
  if (meter.model !== profile.model) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: `Device model '${modelName(meter.model)}' does not match profile '${modelName(profile.model)}'`,
    });
  }
}
