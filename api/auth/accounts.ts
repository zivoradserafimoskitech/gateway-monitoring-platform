// Who may change whose account.
//
// An account can belong to several organisations, and what the administrator of
// one of them did to it used to reach the others: a password reset in one
// organisation signed them into all of them. So within their own organisation
// an administrator decides who belongs to it and as what. The account itself —
// its password, its second factor, whether it works at all — is theirs only
// while it belongs to nobody else.
import { and, eq, ne, sql } from "drizzle-orm";
import type { Role } from "@contracts/roles";
import { getDb } from "../queries/connection";
import { orgMemberships, users } from "@db/schema";
import { evictUserCacheForUser } from "../lib/auth";
import { isPlatformAdmin, type SessionUser } from "./acting";

export interface AccountFacts {
  id: number;
  email: string;
  platformAdmin: boolean;
  disabled: boolean;
  orgIds: number[];
}

export async function accountFacts(userId: number): Promise<AccountFacts | null> {
  const db = getDb();
  const [u] = await db
    .select({ id: users.id, email: users.email, isSuperadmin: users.isSuperadmin, disabled: users.disabled })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  if (!u) return null;
  const memberships = await db
    .select({ orgId: orgMemberships.orgId })
    .from(orgMemberships)
    .where(eq(orgMemberships.userId, userId));
  return {
    id: u.id,
    email: u.email,
    platformAdmin: isPlatformAdmin(u),
    disabled: u.disabled !== 0,
    orgIds: memberships.map((m) => m.orgId),
  };
}

type Manager = Pick<SessionUser, "orgId" | "platformAdmin"> | null;

/** Why this person may not decide about the account itself; null = they may. */
export function whyNotManage(by: Manager, account: Pick<AccountFacts, "platformAdmin" | "orgIds">): string | null {
  if (!by || by.platformAdmin) return null; // null: sign-in is switched off
  if (account.platformAdmin) return "This is a platform administrator's account";
  if (account.orgIds.some((id) => id !== by.orgId)) {
    return "This person also belongs to another organization. You decide about their role in yours, or remove them from it; their password and sign-in are not yours to change";
  }
  return null;
}

/** An organisation without an administrator cannot let anybody in any more. */
export async function isOnlyAdmin(orgId: number, userId: number): Promise<boolean> {
  const db = getDb();
  const [mine] = await db
    .select({ role: orgMemberships.role })
    .from(orgMemberships)
    .where(and(eq(orgMemberships.orgId, orgId), eq(orgMemberships.userId, userId)))
    .limit(1);
  if (mine?.role !== "admin") return false;
  const [others] = await db
    .select({ n: sql<number>`count(*)` })
    .from(orgMemberships)
    .innerJoin(users, eq(orgMemberships.userId, users.id))
    .where(
      and(
        eq(orgMemberships.orgId, orgId),
        eq(orgMemberships.role, "admin"),
        ne(orgMemberships.userId, userId),
        eq(users.disabled, 0),
      ),
    );
  return Number(others?.n ?? 0) === 0;
}

export async function setMembership(userId: number, orgId: number, role: Role): Promise<void> {
  await getDb()
    .insert(orgMemberships)
    .values({ userId, orgId, role })
    .onDuplicateKeyUpdate({ set: { role } });
  await settleHome(userId);
}

export async function removeMembership(userId: number, orgId: number): Promise<void> {
  await getDb()
    .delete(orgMemberships)
    .where(and(eq(orgMemberships.userId, userId), eq(orgMemberships.orgId, orgId)));
  await settleHome(userId);
}

/** What versions before 0046 read, during an update and after a rollback. They
 *  know no engineer; what an engineer does, their operator may. */
export const legacyRole = (role: Role): "admin" | "operator" | "viewer" => (role === "engineer" ? "operator" : role);

/** The home organisation is where a session starts. Somebody who no longer
 *  belongs to it gets another one of theirs; with none left they can still
 *  sign in, and see nothing until somebody invites them. */
export async function settleHome(userId: number): Promise<void> {
  const db = getDb();
  const [u] = await db
    .select({ orgId: users.orgId, isSuperadmin: users.isSuperadmin })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  if (u && !isPlatformAdmin(u)) {
    const memberships = await db
      .select({ orgId: orgMemberships.orgId, role: orgMemberships.role })
      .from(orgMemberships)
      .where(eq(orgMemberships.userId, userId))
      .orderBy(orgMemberships.orgId);
    const home = memberships.find((m) => m.orgId === u.orgId) ?? memberships.at(0);
    await db
      .update(users)
      .set({ orgId: home?.orgId ?? null, role: legacyRole(home?.role ?? "viewer") })
      .where(eq(users.id, userId));
  }
  evictUserCacheForUser(userId);
}
