// Keys for the REST interface. The key itself is given out once, when it is
// made; afterwards only its beginning tells one from another.
import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { desc, eq } from "drizzle-orm";
import { createRouter, admin } from "../middleware";
import { getDb } from "../queries/connection";
import { parseJson } from "../queries/json";
import { API_SCOPES } from "@contracts/api-scopes";
import { apiKeys, orgs } from "@db/schema";
import { generateApiKey } from "../lib/api-keys";
import { assertOrgWrite, orgWhere, ownerOrShared } from "../lib/org-scope";

export const apiKeysRouter = createRouter({
  list: admin.query(async ({ ctx }) => {
    const rows = await getDb()
      .select({
        id: apiKeys.id,
        name: apiKeys.name,
        prefix: apiKeys.prefix,
        createdAt: apiKeys.createdAt,
        lastUsedAt: apiKeys.lastUsedAt,
        revokedAt: apiKeys.revokedAt,
        expiresAt: apiKeys.expiresAt,
        scopes: apiKeys.scopes,
        orgId: apiKeys.orgId,
        orgName: orgs.name,
      })
      .from(apiKeys)
      .leftJoin(orgs, eq(orgs.id, apiKeys.orgId))
      .where(orgWhere(ctx.user, apiKeys.orgId))
      .orderBy(desc(apiKeys.createdAt), desc(apiKeys.id));
    return rows.map((r) => ({ ...r, scopes: parseJson<string[]>(r.scopes) }));
  }),

  create: admin
    .input(
      z.object({
        name: z.string().trim().min(1).max(255),
        expiresAt: z.string().datetime().optional(),
        // Without scopes a key may only read; see contracts/api-scopes.ts.
        scopes: z.array(z.enum(API_SCOPES)).optional(),
        /** For a platform administrator. */
        orgId: z.number().optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const orgId = await ownerOrShared(ctx.user, input.orgId);
      // A key opens the data of its organisation: one of nobody opens nothing.
      if (orgId === null) throw new TRPCError({ code: "BAD_REQUEST", message: "Choose an organization first" });
      Object.assign(ctx.audit, { note: input.name, orgId });
      const expiresAt = input.expiresAt ? new Date(input.expiresAt) : null;
      if (expiresAt && expiresAt <= new Date()) throw new TRPCError({ code: "BAD_REQUEST", message: "The end must be in the future" });
      const { raw, hash, prefix } = generateApiKey();
      const [made] = await getDb()
        .insert(apiKeys)
        .values({ name: input.name, keyHash: hash, prefix, createdBy: ctx.user?.id ?? null, orgId, expiresAt, scopes: input.scopes ?? null })
        .$returningId();
      return { id: made.id, key: raw, prefix, name: input.name };
    }),

  revoke: admin.input(z.object({ id: z.number() })).mutation(async ({ input, ctx }) => {
    const db = getDb();
    const [key] = await db.select({ name: apiKeys.name, orgId: apiKeys.orgId }).from(apiKeys).where(eq(apiKeys.id, input.id)).limit(1);
    assertOrgWrite(ctx.user, key?.orgId, "API key");
    Object.assign(ctx.audit, { note: key.name, orgId: key.orgId });
    await db.update(apiKeys).set({ revokedAt: new Date() }).where(eq(apiKeys.id, input.id));
    return { ok: true };
  }),
});
