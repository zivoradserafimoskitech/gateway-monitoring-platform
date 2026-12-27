// v8/D2: multi-tenancy scoping helpers.
//
// Model: a caller acts in one organisation (api/auth/acting.ts) and sees that
// one; a platform administrator looking at the whole platform sees all of them.
// In open demo mode (AUTH_REQUIRED=false, no caller) everything is unrestricted.
//
// Reads: lists add orgWhere(ctx.user, table.orgId); by-id reads use 404
// (NOT_FOUND) for foreign-org rows so existence isn't leaked.
// Mutations: target row's orgId must match the caller's org → 403 FORBIDDEN;
// creations stamp orgId = caller's org (a platform administrator may name one).
import { eq, isNull, or, type SQL, type Column } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import { getDb } from "../queries/connection";
import { gateways, meters, orgs, sites } from "@db/schema";

export interface Caller {
  orgId: number | null;
  /** Looks at the whole platform. */
  isSuperadmin: boolean;
}

export function isSuper(user: Caller | null | undefined): boolean {
  if (!user) return true; // open demo mode
  return Boolean(user.isSuperadmin); // a raw driver hands a boolean back as 1
}

/** WHERE fragment: undefined for superadmin (no filter), else eq(column, org). */
export function orgWhere(user: Caller | null, column: Column): SQL | undefined {
  return isSuper(user) ? undefined : eq(column, user!.orgId ?? -1);
}

/** Org to stamp on newly created rows (superadmin may override explicitly). */
export function stampOrg(user: Caller | null, explicit?: number | null): number | null {
  if (!user) return explicit ?? null;
  if (isSuper(user)) return explicit ?? user.orgId ?? null;
  return user.orgId ?? null;
}

/** 403 when the row's org differs from the caller's (mutations). */
export function assertRowOrg(user: Caller | null, rowOrgId: number | null, what = "Resource"): void {
  if (isSuper(user)) return;
  if (rowOrgId !== (user!.orgId ?? -1)) {
    throw new TRPCError({ code: "FORBIDDEN", message: `${what} belongs to another organization` });
  }
}

/** 404 when the row doesn't exist or belongs to another org (by-id reads). */
export function assertRowOrgRead<T extends { orgId: number | null } | null | undefined>(user: Caller | null, row: T, what = "Resource"): asserts row is NonNullable<T> {
  if (!row) throw new TRPCError({ code: "NOT_FOUND", message: `${what} not found` });
  if (!isSuper(user) && row.orgId !== (user!.orgId ?? -1)) {
    throw new TRPCError({ code: "NOT_FOUND", message: `${what} not found` });
  }
}

// ─── Typed fetch helpers for the hot checks ──────────────────────────────────
export async function meterOrg(id: number): Promise<number | null | undefined> {
  const rows = await getDb().select({ orgId: meters.orgId }).from(meters).where(eq(meters.id, id)).limit(1);
  return rows[0] ? rows[0].orgId : undefined;
}

export async function gatewayOrg(id: number): Promise<number | null | undefined> {
  const rows = await getDb().select({ orgId: gateways.orgId }).from(gateways).where(eq(gateways.id, id)).limit(1);
  return rows[0] ? rows[0].orgId : undefined;
}

export async function siteOrg(id: number): Promise<number | null | undefined> {
  const rows = await getDb().select({ orgId: sites.orgId }).from(sites).where(eq(sites.id, id)).limit(1);
  return rows[0] ? rows[0].orgId : undefined;
}

/** Read-guard by id: 404 when missing or foreign org. */
export function assertOrgRead(user: Caller | null, org: number | null | undefined, what: string): void {
  if (org === undefined) throw new TRPCError({ code: "NOT_FOUND", message: `${what} not found` });
  if (!isSuper(user) && org !== (user!.orgId ?? -1)) {
    throw new TRPCError({ code: "NOT_FOUND", message: `${what} not found` });
  }
}

/** Mutation-guard by id: 404 when missing, 403 when foreign org. */
export function assertOrgWrite(user: Caller | null, org: number | null | undefined, what: string): void {
  if (org === undefined) throw new TRPCError({ code: "NOT_FOUND", message: `${what} not found` });
  if (!isSuper(user) && org !== (user!.orgId ?? -1)) {
    throw new TRPCError({ code: "FORBIDDEN", message: `${what} belongs to another organization` });
  }
}

/** The organisation of something new: that of the site it is for, else the one
 *  a platform administrator names, else the caller's own. Hardware and sites of
 *  nobody would be seen by nobody; a report or a tariff without an organisation
 *  is the platform's, for everybody (`shared`). */
export async function orgForNew(
  user: Caller | null,
  { siteId, orgId, shared = false }: { siteId?: number | null; orgId?: number; shared?: boolean } = {},
): Promise<number | null> {
  let org = stampOrg(user, orgId);
  if (siteId != null) {
    const ofSite = await siteOrg(siteId);
    assertOrgWrite(user, ofSite, "Site");
    org = ofSite ?? null;
  }
  if (user && org === null && !shared) throw new TRPCError({ code: "BAD_REQUEST", message: "Choose an organization first" });
  return org;
}

/** What is put at a site belongs to the organisation of the site. A platform
 *  administrator may write everybody's, and still must not mix them up. */
export async function assertSiteOf(user: Caller | null, siteId: number | null | undefined, orgId: number | null | undefined): Promise<void> {
  if (siteId == null) return;
  const org = await siteOrg(siteId);
  assertOrgWrite(user, org, "Site");
  if (org !== (orgId ?? null)) throw new TRPCError({ code: "BAD_REQUEST", message: "Site belongs to another organization" });
}

// ─── What may also belong to nobody, and then holds for everybody ────────────
// Alarm rules, channels, planned work: the platform has some of its own, for
// every organisation. All see them, and only a platform administrator changes
// them.
interface Owned {
  orgId: number | null;
}

/** What the caller sees: their organisation's, and what holds for everybody. */
export const ownOrShared = (user: Caller | null, column: Column): SQL | undefined =>
  isSuper(user) ? undefined : or(eq(column, user!.orgId ?? -1), isNull(column));

export const mayChange = (user: Caller | null, row: Owned): boolean => isSuper(user) || row.orgId === user!.orgId;

export function assertMayChange<T extends Owned>(user: Caller | null, row: T | undefined, what: string): asserts row is T {
  if (row && row.orgId === null && !isSuper(user)) {
    throw new TRPCError({ code: "FORBIDDEN", message: `${what} applies to every organization: only a platform administrator can change it` });
  }
  assertOrgWrite(user, row?.orgId, what);
}

/** Whose something new is that is about no device or site in particular. Who
 *  looks at the whole platform has to say so: null = everybody's. */
export async function ownerOrShared(user: Caller | null, orgId: number | null | undefined): Promise<number | null> {
  if (!isSuper(user)) {
    if (orgId !== undefined && orgId !== user!.orgId) {
      throw new TRPCError({ code: "FORBIDDEN", message: "Only a platform administrator can do this for other organizations" });
    }
    return stampOrg(user);
  }
  if (orgId == null) {
    if (user && orgId === undefined) throw new TRPCError({ code: "BAD_REQUEST", message: "Say for whom this is: for one organization, or for everybody" });
    return null;
  }
  const [org] = await getDb().select({ id: orgs.id }).from(orgs).where(eq(orgs.id, orgId)).limit(1);
  if (!org) throw new TRPCError({ code: "NOT_FOUND", message: "Organization not found" });
  return orgId;
}
