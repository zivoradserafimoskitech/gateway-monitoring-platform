// v7/C12: control tRPC — execute setpoints (operator/admin), inspect the
// writable whitelist and the command history (any authenticated user).
import { z } from "zod";
import { desc, eq } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import { authed, createRouter, operator } from "../middleware";
import { getDb } from "../queries/connection";
import { commands, meters } from "@db/schema";
import { ControlError, controllableForModel, executeAndLog, executeControl, verificationForModel } from "../control/execute";
import { emergencyStop, releaseStop } from "../control/stop";
import { assertOrgRead, assertOrgWrite, meterOrg } from "../lib/org-scope";

export const controlRouter = createRouter({
  // Whitelist for one device (drives the UI control panel).
  controllableFor: authed
    .input(z.object({ meterId: z.number() }))
    .query(async ({ input, ctx }) => {
      assertOrgRead(ctx.user, await meterOrg(input.meterId), "Device"); // v8/D2
      const db = getDb();
      const rows = await db.select().from(meters).where(eq(meters.id, input.meterId)).limit(1);
      if (!rows[0]) throw new TRPCError({ code: "NOT_FOUND", message: "Device not found" });
      return controllableForModel(rows[0].model);
    }),

  // Wave 5 / T1: verification state of the meter's device profile (drives the
  // "control unavailable — profile unverified" UI). null = no profile at all.
  profileStatus: authed
    .input(z.object({ meterId: z.number() }))
    .query(async ({ input, ctx }) => {
      assertOrgRead(ctx.user, await meterOrg(input.meterId), "Device"); // v8/D2
      const db = getDb();
      const rows = await db.select().from(meters).where(eq(meters.id, input.meterId)).limit(1);
      if (!rows[0]) throw new TRPCError({ code: "NOT_FOUND", message: "Device not found" });
      // §9.4: the lock rides along with the verification state because both
      // answer the same question the screen is asking — may this device be
      // commanded right now — and one query is cheaper than two.
      const verification = await verificationForModel(rows[0].model);
      return {
        ...(verification ?? {}),
        verificationStatus: verification?.verificationStatus ?? null,
        allowUnverifiedControl: verification?.allowUnverifiedControl ?? false,
        lockedAt: rows[0].controlLockedAt,
        lockReason: rows[0].controlLockReason,
      };
    }),

  execute: operator
    .input(
      z.object({
        meterId: z.number(),
        key: z.string().min(1).max(64),
        value: z.number().finite(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const db = getDb();
      const rows = await db.select().from(meters).where(eq(meters.id, input.meterId)).limit(1);
      const meter = rows[0];
      if (!meter) throw new TRPCError({ code: "NOT_FOUND", message: "Device not found" });
      assertOrgWrite(ctx.user, meter.orgId, "Device"); // v8/D2
      try {
        return await executeAndLog(meter, input.key, input.value, ctx.user?.id ?? null);
      } catch (err) {
        if (err instanceof ControlError) {
          throw new TRPCError({ code: "BAD_REQUEST", message: err.message });
        }
        throw err;
      }
    }),

  // §9.4: rehearse a setpoint. Same code path as the real write, stopping
  // before the bus — so what this reports is what would happen, not a second
  // implementation's opinion of it. Operator-gated like the real thing:
  // knowing a device's writable range and verification state is not something
  // to hand to a viewer.
  preview: operator
    .input(
      z.object({
        meterId: z.number(),
        key: z.string().min(1).max(64),
        value: z.number().finite(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const db = getDb();
      const rows = await db.select().from(meters).where(eq(meters.id, input.meterId)).limit(1);
      const meter = rows[0];
      if (!meter) throw new TRPCError({ code: "NOT_FOUND", message: "Device not found" });
      assertOrgWrite(ctx.user, meter.orgId, "Device");
      try {
        return await executeControl(meter, input.key, input.value, { dryRun: true });
      } catch (err) {
        // A rejection IS the useful answer here — report it as a result rather
        // than an error, so the caller sees why without a failed request.
        if (err instanceof ControlError) {
          return { status: "failed" as const, detail: err.message };
        }
        throw err;
      }
    }),

  // §9.4 emergency stop (api/control/stop.ts): the lock at once, then zero.
  // The answer says whether the device has confirmed it.
  setLock: operator
    .input(
      z.object({
        meterId: z.number(),
        locked: z.boolean(),
        reason: z.string().max(255).optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const db = getDb();
      const rows = await db.select().from(meters).where(eq(meters.id, input.meterId)).limit(1);
      const meter = rows[0];
      if (!meter) throw new TRPCError({ code: "NOT_FOUND", message: "Device not found" });
      assertOrgWrite(ctx.user, meter.orgId, "Device");
      if (!input.locked) {
        await releaseStop(meter.id);
        return { ok: true, locked: false, stopped: false, safeState: null };
      }
      const res = await emergencyStop(meter, ctx.user?.id ?? null, input.reason?.trim() || null);
      return { ok: true, locked: true, stopped: res.stopped, safeState: res.detail };
    }),

  history: authed
    .input(z.object({ meterId: z.number(), limit: z.number().min(1).max(100).default(20) }))
    .query(async ({ input, ctx }) => {
      assertOrgRead(ctx.user, await meterOrg(input.meterId), "Device"); // v8/D2
      const db = getDb();
      return db
        .select({
          id: commands.id,
          kind: commands.kind,
          status: commands.status,
          controlKey: commands.controlKey,
          controlValue: commands.controlValue,
          result: commands.result,
          userId: commands.userId,
          createdAt: commands.createdAt,
        })
        .from(commands)
        .where(eq(commands.meterId, input.meterId))
        .orderBy(desc(commands.createdAt), desc(commands.id))
        .limit(input.limit);
    }),
});
