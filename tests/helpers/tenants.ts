// Organisations, their people, and calls made as one of them — through the
// whole router, so that every guard on the way is part of the test.
import { eq } from "drizzle-orm";
import type { Role } from "@contracts/roles";
import { apiKeys, orgMemberships, orgs, users } from "@db/schema";
import type { ApiKey, InsertUser, Session, User } from "@db/schema";
import type { getDb } from "../../api/queries/connection";

type Db = ReturnType<typeof getDb>;

let n = 0;

export async function addOrg(db: Db, name = `Org ${++n}`): Promise<number> {
  const [{ id }] = await db.insert(orgs).values({ name }).$returningId();
  return id;
}

export async function addUser(db: Db, orgId: number | null, role: Role, over: Partial<InsertUser> = {}): Promise<User> {
  const [{ id }] = await db
    .insert(users)
    .values({ email: `u${++n}@test.invalid`, name: `${role} ${n}`, passwordHash: "-", role: role === "engineer" ? "operator" : role, orgId, ...over })
    .$returningId();
  if (orgId !== null) await db.insert(orgMemberships).values({ userId: id, orgId, role });
  return (await db.select().from(users).where(eq(users.id, id)))[0];
}

/** The API as this account sees it; null = not signed in. `session` says how
 *  and where they are signed in: at home, with a password, unless it says so. */
export async function as(user: User | null, session: Partial<Session> = {}) {
  const { appRouter } = await import("../../api/router");
  const { getDb } = await import("../../api/queries/connection");
  const { actingAs } = await import("../../api/auth/acting");
  let caller = null;
  if (user) {
    const memberships = await getDb()
      .select({ orgId: orgMemberships.orgId, role: orgMemberships.role, requireMfa: orgs.requireMfa })
      .from(orgMemberships)
      .innerJoin(orgs, eq(orgMemberships.orgId, orgs.id))
      .where(eq(orgMemberships.userId, user.id));
    caller = actingAs(user, { actingOrgId: null, limitedToOrgId: null, viaSso: false, ...session }, memberships);
    if (!caller) throw new Error(`${user.email} is not signed in: the session is good for nothing`);
  }
  return appRouter.createCaller({
    req: new Request("http://localhost/"),
    resHeaders: new Headers(),
    user: caller,
    sessionToken: null,
    ip: "192.0.2.1",
  });
}

/** A key for the REST API. */
export async function addApiKey(db: Db, orgId: number, scopes: string[] | null, role: ApiKey["role"] = "operator"): Promise<string> {
  const { generateApiKey } = await import("../../api/lib/api-keys");
  const { raw, hash, prefix } = generateApiKey();
  await db.insert(apiKeys).values({ name: `key ${++n}`, keyHash: hash, prefix, role, orgId, scopes });
  return raw;
}
