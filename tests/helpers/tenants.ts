// Organisations, their people, and calls made as one of them — through the
// whole router, so that every guard on the way is part of the test.
import { eq } from "drizzle-orm";
import { apiKeys, orgMemberships, orgs, users } from "@db/schema";
import type { InsertUser, User } from "@db/schema";
import type { getDb } from "../../api/queries/connection";

type Db = ReturnType<typeof getDb>;

let n = 0;

export async function addOrg(db: Db, name = `Org ${++n}`): Promise<number> {
  const [{ id }] = await db.insert(orgs).values({ name }).$returningId();
  return id;
}

export async function addUser(db: Db, orgId: number | null, role: User["role"], over: Partial<InsertUser> = {}): Promise<User> {
  const [{ id }] = await db
    .insert(users)
    .values({ email: `u${++n}@test.invalid`, name: `${role} ${n}`, passwordHash: "-", role, orgId, ...over })
    .$returningId();
  if (orgId !== null) await db.insert(orgMemberships).values({ userId: id, orgId, role });
  return (await db.select().from(users).where(eq(users.id, id)))[0];
}

/** The API as this user sees it; null = not signed in. */
export async function as(user: User | null) {
  const { appRouter } = await import("../../api/router");
  return appRouter.createCaller({
    req: new Request("http://localhost/"),
    resHeaders: new Headers(),
    user,
    sessionToken: null,
  });
}

/** A key for the REST API. */
export async function addApiKey(db: Db, orgId: number, scopes: string[] | null, role: User["role"] = "operator"): Promise<string> {
  const { generateApiKey } = await import("../../api/lib/api-keys");
  const { raw, hash, prefix } = generateApiKey();
  await db.insert(apiKeys).values({ name: `key ${++n}`, keyHash: hash, prefix, role, orgId, scopes });
  return raw;
}
