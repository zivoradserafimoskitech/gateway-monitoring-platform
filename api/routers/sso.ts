// §9.12: the identity providers people may sign in through. What the sign-in
// screen shows of them: auth.signInOptions.
import { z } from "zod";
import { desc, eq } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import { ROLES } from "@contracts/roles";
import { admin, createRouter } from "../middleware";
import { getDb } from "../queries/connection";
import { oidcProviders, orgs } from "@db/schema";
import { assertOrgWrite, isSuper, orgWhere } from "../lib/org-scope";
import { encryptSecret } from "../lib/totp";
import { parseEgressUrl, BlockedEgressError } from "../lib/egress";
import { parseDomains } from "../auth/oidc";
import { invalidateJwksCache } from "../auth/oidc-flow";

async function orgOf(id: number): Promise<number | null> {
  const [row] = await getDb().select({ orgId: oidcProviders.orgId }).from(oidcProviders).where(eq(oidcProviders.id, id)).limit(1);
  if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "Provider not found" });
  return row.orgId;
}

export const ssoRouter = createRouter({
  list: admin.query(async ({ ctx }) => {
    // The client secret is never returned — not even to an admin, not even
    // encrypted. No screen needs it back.
    return getDb()
      .select({
        id: oidcProviders.id,
        name: oidcProviders.name,
        issuer: oidcProviders.issuer,
        clientId: oidcProviders.clientId,
        authorizationEndpoint: oidcProviders.authorizationEndpoint,
        tokenEndpoint: oidcProviders.tokenEndpoint,
        jwksUri: oidcProviders.jwksUri,
        scopes: oidcProviders.scopes,
        allowedDomains: oidcProviders.allowedDomains,
        autoProvision: oidcProviders.autoProvision,
        defaultRole: oidcProviders.defaultRole,
        enabled: oidcProviders.enabled,
        orgId: oidcProviders.orgId,
        orgName: orgs.name,
        createdAt: oidcProviders.createdAt,
      })
      .from(oidcProviders)
      .leftJoin(orgs, eq(oidcProviders.orgId, orgs.id))
      .where(orgWhere(ctx.user, oidcProviders.orgId))
      .orderBy(desc(oidcProviders.createdAt), desc(oidcProviders.id));
  }),

  save: admin
    .input(
      z.object({
        id: z.number().optional(),
        name: z.string().min(1).max(255),
        issuer: z.string().url().max(500),
        clientId: z.string().min(1).max(255),
        // Omitted on an update = keep the stored one. The secret cannot be
        // read back, so a form that round-tripped a blank would silently erase
        // the thing the integration depends on.
        clientSecret: z.string().min(1).max(500).optional(),
        authorizationEndpoint: z.string().url().max(500),
        tokenEndpoint: z.string().url().max(500),
        jwksUri: z.string().url().max(500),
        scopes: z.string().min(1).max(255).default("openid email profile"),
        allowedDomains: z.array(z.string().max(255)).max(100).default([]),
        autoProvision: z.boolean().default(false),
        defaultRole: z.enum(ROLES).default("viewer"),
        // Created disabled: a half-configured provider on the login screen is
        // a button that fails in front of a customer.
        enabled: z.boolean().default(false),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      // This server fetches these endpoints, so they go through the same SSRF
      // checks as every other outbound target.
      for (const url of [input.authorizationEndpoint, input.tokenEndpoint, input.jwksUri]) {
        try {
          parseEgressUrl(url);
        } catch (e) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: e instanceof BlockedEgressError ? e.message : "Give the full address, starting with https://",
          });
        }
      }
      // A provider without an organisation can sign in ANY account
      // (mayLinkAccount): only who looks at the whole platform makes one.
      const orgId = input.id ? await orgOf(input.id) : isSuper(ctx.user) ? null : ctx.user!.orgId;
      if (input.id) assertOrgWrite(ctx.user, orgId, "Provider");
      else if (orgId === null && !isSuper(ctx.user)) {
        throw new TRPCError({ code: "FORBIDDEN", message: "You do not belong to an organization" });
      }
      const allowedDomains = parseDomains(input.allowedDomains);
      if (allowedDomains.length === 0 && (input.autoProvision || orgId !== null)) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: input.autoProvision
            ? "Automatic provisioning needs an allowed-domain list — an empty list would admit any address the provider returns"
            : "Name the email domains of your people: the sign-in screen offers this provider to them",
        });
      }
      const { id, clientSecret, ...values } = { ...input, allowedDomains };
      const secret = clientSecret ? { clientSecretEnc: encryptSecret(clientSecret) } : {};
      const db = getDb();
      invalidateJwksCache();
      if (id) {
        await db.update(oidcProviders).set({ ...values, ...secret }).where(eq(oidcProviders.id, id));
        return { id };
      }
      const [inserted] = await db.insert(oidcProviders).values({ ...values, ...secret, orgId }).$returningId();
      return { id: inserted.id };
    }),

  remove: admin.input(z.object({ id: z.number() })).mutation(async ({ ctx, input }) => {
    assertOrgWrite(ctx.user, await orgOf(input.id), "Provider");
    await getDb().delete(oidcProviders).where(eq(oidcProviders.id, input.id));
    invalidateJwksCache();
    return { ok: true };
  }),
});
