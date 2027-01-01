import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { eq, desc, sql } from "drizzle-orm";
import { authed, createRouter, engineer, operator } from "../middleware";
import { getDb } from "../queries/connection";
import { gateways, meters, sites, commands } from "@db/schema";
import { getTelemetryStore } from "../telemetry";
import type { GatewayModel } from "@contracts/modbus";
import { defaultTopicPrefix, defaultTransport, INVALID_UID, isGatewayUid } from "@contracts/topics";
import { problemOf } from "../ingest/condition";
import { fleetChanged } from "../ingest/fleet";
import { sendReadNow, getMqttStatus } from "../mqtt/service";
import { removeGateway } from "../orgs/removal";
import { isDuplicateKey } from "../queries/errors";
import { assertOrgRead, assertOrgWrite, assertSiteOf, orgForNew, orgWhere } from "../lib/org-scope";

const TOPIC_PREFIX = z
  .string()
  .trim()
  .max(255)
  .regex(/^[A-Za-z0-9_/-]*$/, "Topic prefix may only contain letters, digits, '-', '_' or '/'");

const uidTaken = () => new TRPCError({ code: "CONFLICT", message: "A gateway with this UID already exists" });

export const gatewaysRouter = createRouter({
  mqttStatus: authed.query(() => getMqttStatus()),

  list: authed.query(async ({ ctx }) => {
    const db = getDb();
    // v8/D2: non-superadmin sees only their org's gateways.
    const rows = await db
      .select({
        gateway: gateways,
        siteName: sites.name,
        meterCount: sql<number>`(select count(*) from ${meters} where ${meters.gatewayId} = ${gateways.id})`,
      })
      .from(gateways)
      .leftJoin(sites, eq(gateways.siteId, sites.id))
      .where(orgWhere(ctx.user, gateways.orgId))
      .orderBy(desc(gateways.createdAt), desc(gateways.id));
    return rows.map((r) => ({ ...r.gateway, siteName: r.siteName, meterCount: Number(r.meterCount) }));
  }),

  // v8/D5: heartbeat diagnostics — cheap queries, no loops. lastSeenAt +
  // samples/min over the last 5 min (telemetry rows across the gateway's
  // meters), poller stats for TCP/direct gateways, in-flight OTA jobs.
  diagnostics: authed.input(z.object({ id: z.number() })).query(async ({ input, ctx }) => {
    const db = getDb();
    const gwRows = await db.select().from(gateways).where(eq(gateways.id, input.id)).limit(1);
    const gw = gwRows[0];
    assertOrgRead(ctx.user, gw?.orgId, "Gateway");
    // Through the store: under TELEMETRY_STORE=timescale the MySQL table this
    // used to count is empty, and every gateway read 0 messages a minute.
    const gwMeterIds = (await db.select({ id: meters.id }).from(meters).where(eq(meters.gatewayId, input.id))).map(
      (m) => m.id,
    );
    const samples5min = await getTelemetryStore().sampleCount(gwMeterIds, new Date(Date.now() - 5 * 60_000));
    const { getPollerStatus } = await import("../poller/service");
    const { activeOtaJobs } = await import("../ota/manager");
    let poller: ReturnType<typeof getPollerStatus>["devices"] | null = null;
    if (gw.transport === "tcp") {
      const ids = new Set(gwMeterIds);
      poller = getPollerStatus().devices.filter((d) => ids.has(d.id));
    }
    return {
      lastSeenAt: gw.lastSeenAt,
      status: gw.status,
      firmwareVersion: gw.firmwareVersion,
      configVersion: gw.configVersion,
      samples5min,
      msgPerMin: Math.round((samples5min / 5) * 10) / 10,
      poller,
      activeOtaJobs: await activeOtaJobs(input.id),
    };
  }),

  get: authed.input(z.object({ id: z.number() })).query(async ({ input, ctx }) => {
    const db = getDb();
    const gw = await db.select().from(gateways).where(eq(gateways.id, input.id)).limit(1);
    assertOrgRead(ctx.user, gw[0]?.orgId, "Gateway");
    const meterRows = await db
      .select()
      .from(meters)
      .where(eq(meters.gatewayId, input.id))
      .orderBy(meters.modbusAddress);
    const cmdRows = await db
      .select()
      .from(commands)
      .where(eq(commands.gatewayId, input.id))
      .orderBy(desc(commands.createdAt), desc(commands.id))
      .limit(20);
    return { gateway: { ...gw[0], lastProblem: problemOf(gw[0], meterRows) }, meters: meterRows, commands: cmdRows };
  }),

  create: engineer
    .input(
      z.object({
        uid: z
          .string()
          .trim()
          .refine(isGatewayUid, INVALID_UID),
        name: z.string().min(1).max(255),
        model: z.enum(["G30", "C30"]),
        siteId: z.number().optional().nullable(),
        topicPrefix: TOPIC_PREFIX.optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const db = getDb();
      const existing = await db.select().from(gateways).where(eq(gateways.uid, input.uid)).limit(1);
      if (existing[0]) throw uidTaken();
      const orgId = await orgForNew(ctx.user, { siteId: input.siteId }); // v8/D2
      let inserted: { id: number }[];
      try {
        inserted = await db
          .insert(gateways)
          .values({
            uid: input.uid,
            name: input.name,
            model: input.model,
            transport: defaultTransport(input.model),
            topicPrefix: input.topicPrefix || defaultTopicPrefix(input.model),
            siteId: input.siteId ?? null,
            orgId,
          })
          .$returningId();
      } catch (err) {
        // v6/R2: concurrent creates race past the pre-check — translate the
        // unique-index violation into the same friendly message.
        if (isDuplicateKey(err)) throw uidTaken();
        throw err;
      }
      fleetChanged();
      const rows = await db.select().from(gateways).where(eq(gateways.id, inserted[0].id)).limit(1);
      return rows[0];
    }),

  update: engineer
    .input(
      z.object({
        id: z.number(),
        name: z.string().min(1).max(255).optional(),
        siteId: z.number().nullable().optional(),
        topicPrefix: TOPIC_PREFIX.optional(), // empty = the usual one
        firmware: z.string().max(64).optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const db = getDb();
      const { id, ...patch } = input;
      const [gateway] = await db.select().from(gateways).where(eq(gateways.id, id)).limit(1);
      assertOrgWrite(ctx.user, gateway?.orgId, "Gateway");
      await assertSiteOf(ctx.user, input.siteId, gateway.orgId);
      if (patch.topicPrefix === "") patch.topicPrefix = defaultTopicPrefix(gateway.model as GatewayModel);
      if (Object.keys(patch).length > 0) await db.update(gateways).set(patch).where(eq(gateways.id, id));
      fleetChanged();
      return (await db.select().from(gateways).where(eq(gateways.id, id)).limit(1))[0];
    }),

  remove: engineer.input(z.object({ id: z.number(), force: z.boolean().optional() })).mutation(async ({ input, ctx }) => {
    const [gateway] = await getDb().select().from(gateways).where(eq(gateways.id, input.id)).limit(1);
    assertOrgWrite(ctx.user, gateway?.orgId, "Gateway");
    const owners = await getDb().selectDistinct({ orgId: meters.orgId }).from(meters).where(eq(meters.gatewayId, input.id));
    for (const { orgId } of owners) assertOrgWrite(ctx.user, orgId, "A device of this gateway");
    ctx.audit.note = `${gateway.name} (${gateway.uid})`;
    return { ok: true, ...(await removeGateway(gateway, { userId: ctx.user?.id ?? null, force: input.force })) };
  }),

  readNow: operator
    .input(z.object({ gatewayId: z.number(), meterId: z.number() }))
    .mutation(async ({ input, ctx }) => {
      const db = getDb();
      const rows = await db.select().from(gateways).where(eq(gateways.id, input.gatewayId)).limit(1);
      assertOrgWrite(ctx.user, rows[0]?.orgId, "Gateway");
      return sendReadNow(rows[0], input.meterId);
    }),
});
